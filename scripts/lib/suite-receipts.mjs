import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { git, gitRun } from './landing-git.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { withStdinFile } from './stdin-file.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const receiptName = /^[a-f0-9]{64}\.json$/;
const js = /\.[cm]?js$/;
const scriptText = /\.(?:[cm]?js|py|sh)$/;
const quoted = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g;
const documentation = /\.md$/i;
const modulePath = /(?:\bfrom\s+|\bimport(?:\s*\(\s*|\s+)|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const driver = 'scripts/test/run-all.mjs';
const placementInputs = {
  devbox: ['scripts/res/res', 'scripts/res/devbox_disk.py', 'scripts/res/dynamic_capacity.py', 'scripts/res/host_records.py', 'scripts/res/host_samples.py'],
  mini2: ['scripts/mini2-run.mjs', 'scripts/res/mini2_control.py', 'scripts/res/mini2_link.py',
    'scripts/res/dynamic_capacity.py', 'scripts/res/host_records.py', 'scripts/res/host_samples.py',
    'scripts/res/simulator-costs.json', 'scripts/res/sim_devices.py', 'scripts/res/sim_boot_cost.py'],
};

const testFile = /^scripts\/(?:res\/|resource-cleanup\/)?test[/_]/;
// These modules name suites and inputs in tables. They do not load them.
const nameTables = new Set([driver, 'scripts/lib/suite-registry.mjs', 'scripts/lib/suite-selection.mjs', 'scripts/lib/suite-receipts.mjs']);
// Computed paths in runner and transport modules that were read by hand. Any
// other computed path makes every production file an input of each suite.
const reviewedReferences = new Set([
  // The file list is literal, in the statement above.
  'scripts/mini2-run.mjs: path.join(here, file)',
  // A local `root` below RES_DIR, not the kit root of the same name.
  'scripts/lib/queue-stall-watch.mjs: path.join(root, pool)',
  'scripts/lib/queue-stall-watch.mjs: path.join(root, pool, name, \'info\')',
]);
const escaped = value => value.replace(/[$]/g, '\\$&');

// Paths a runner or transport module builds from its own location but that no
// literal names. `named` tells whether a text names a tracked file.
function computedReferences(name, source, named) {
  const found = new Set();
  const add = (pattern, accept = () => false) => {
    for (const [text] of source.matchAll(pattern)) if (!accept(text)) found.add(`${name}: ${text.trim().replace(/\s+/g, ' ')}`);
  };
  if (js.test(name)) {
    add(/new URL\((?!\s*(['"`])[^'"`$]*\1\s*,)(?:[^;()]|\([^()]*\))*,\s*import\.meta\.url\s*\)/g);
    // A module may import itself, a file named in the call, or a file outside the kit.
    add(/\b(?:import|require)\((?!\s*['"])[^;]*/g, text => named(text) || /^import\(\$\{JSON\.stringify\(import\.meta\.url\)/.test(text) || /^import\(\$\{JSON\.stringify\(path\.join\(chromePlugin\b/.test(text));
    // Names bound to this module's location, and names derived from them.
    const handles = new Set([...source.matchAll(/\b([\w$]+)\s*=\s*[^;\n]*import\.meta\.(?:url|dirname|filename)/g)].map(match => match[1]));
    for (let size = -1; size !== handles.size;) {
      size = handles.size;
      for (const [, derived, from] of source.matchAll(/\b([\w$]+)\s*=\s*(?:fs\.realpathSync(?:\.native)?\(|path\.(?:dirname|join|resolve)\()+([\w$]+)/g))
        if (handles.has(from)) handles.add(derived);
    }
    for (const handle of handles) {
      add(new RegExp(`path\\.(?:join|resolve)\\(\\s*${escaped(handle)}\\s*,(?!\\s*['"])[^)]*\\)`, 'g'));
      add(new RegExp(`\\$\\{${escaped(handle)}\\}[\\w./-]*/[\\w.-]*\\$\\{[^}\\n]*\\}`, 'g'));
    }
  } else if (name.endsWith('.py')) {
    add(/^.*\b(?:run_path|spec_from_file_location|import_module|__import__)\(.*$/gm, named);
    const handles = ['__file__', ...[...source.matchAll(/^\s*(\w+)\s*=.*__file__/gm)].map(match => match[1])].join('|');
    const from = `(?<!\\w)(?:${handles})(?!\\w)(?:\\.\\w+(?:\\([^()\\n]*\\))?|\\[\\w+\\]|\\))*`;
    add(new RegExp(`^.*${from}(?:\\s*/\\s*(?!\\s|['"])|\\.with_name\\((?!\\s*['"])).*$`, 'gm'));
    add(new RegExp(`^.*\\bjoin\\((?:[\\w.]+\\()*${from}\\s*,\\s*(?!\\s|['"]).*$`, 'gm'));
  } else add(/\bdirname\b[^\n]*\)"?\/"?\$[^\s;]*/g);
  return found;
}

// Use Git objects, never mtimes or the candidate's mutable working directory.
// Literal imports, URLs, subprocess paths and fixture files join the closure.
// Opaque JS imports conservatively include production JS inputs. Markdown stays
// out of the fingerprint, so an upstream prose change does not regate a landing
// in progress; `documents` covers it for receipts reused from another run.
// The runner and the transport are inputs of every suite, with each file they
// name, read by URL or import, in JavaScript, Python or shell.
export function suiteInputSnapshots(root, revision, suites) {
  if (!suites.length) return new Map();
  const entries = new Map(git(root, 'ls-tree', '-rz', '--full-tree', revision).split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    return [row.slice(tab + 1), row.slice(0, tab)];
  }));
  const text = new Map(), closures = new Map();
  const scripts = [...entries].filter(([name, metadata]) => metadata.startsWith('100') &&
    (scriptText.test(name) || metadata.startsWith('100755') && !path.posix.extname(name)));
  const oids = [...new Set(scripts.map(([, metadata]) => metadata.split(' ')[2]))];
  if (oids.length) {
    const blobs = withStdinFile(oids.join('\n') + '\n', stdin => spawnSync('git', ['cat-file', '--batch'], { cwd: root,
      stdio: [stdin, 'pipe', 'pipe'], maxBuffer: 64 * 2 ** 20, timeout: 30_000 }));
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
  // Index the tree once. Every suite walks much of the same graph, so scanning
  // all entries for each literal made a full-registry snapshot take minutes.
  const byName = new Map(), under = new Map(), nextFiles = new Map(), runtime = new Map(), unresolved = new Set();
  const add = (map, key, entry) => map.has(key) ? map.get(key).push(entry) : map.set(key, [entry]);
  for (const entry of entries.keys()) {
    add(byName, path.posix.basename(entry), entry);
    for (let dir = path.posix.dirname(entry); dir !== '.'; dir = path.posix.dirname(dir)) add(under, dir, entry);
  }
  const documents = [...entries.keys()].filter(entry => documentation.test(entry));
  function references(name) {
    if (nextFiles.has(name)) return nextFiles.get(name);
    const found = new Set(), source = scriptText.test(name) ? text.get(name) ?? '' : '';
    const include = files => { for (const file of files ?? []) found.add(file); };
    for (const match of source.matchAll(/['"`]([^'"`\n]+)['"`]/g)) {
      const value = match[1];
      if (value.startsWith('node:')) continue;
      if (value.includes('${')) continue;
      if (/\.(?:[cm]?js|py|sh|json|md)$/i.test(value) && !value.includes('/')) include(byName.get(value));
      for (const candidate of [value, path.posix.join(path.posix.dirname(name), value), path.posix.join('scripts', value)].map(v => path.posix.normalize(v))) {
        if (candidate.startsWith('../') || path.posix.isAbsolute(candidate)) continue;
        if (entries.has(candidate)) found.add(candidate);
        else if (/^(?:\.{1,2}\/|scripts\/|templates\/|references\/)/.test(value) && /\.[a-z0-9]+$/i.test(value)) found.add(candidate);
        else if (!value.includes('/') && /\.(?:json|mjs|js|py|sh)$/.test(value)) found.add(candidate);
        else if (value.includes('/') && !value.endsWith('/') && !candidate.startsWith('scripts/test') && !value.includes(' ') && !value.includes(':')
            && candidate !== 'scripts' && candidate !== 'scripts/lib') include(under.get(candidate));
      }
    }
    if (js.test(name) && /\b(?:import|require)\s*\(\s*[a-zA-Z_(]/.test(source.replace(quoted, ' '))) {
      // A truly computed JS import can target production modules that no
      // literal names. Do not interpret strings of generated code or Python
      // imports as opaque JavaScript imports.
      include([...entries.keys()].filter(entry => entry.startsWith('scripts/') && !entry.startsWith('scripts/test/') && js.test(entry)));
    }
    if (name.endsWith('.py')) {
      // Discover local Python modules (including res imports via sys.path).
      for (const [, module] of source.matchAll(/(?:^|[;\n])\s*(?:from|import)\s+([\w.]+)/g)) {
        const suffix = module.replace(/^\.+/, '').replaceAll('.', '/') + '.py';
        for (const candidate of [path.posix.join(path.posix.dirname(name), suffix), `scripts/res/${suffix}`])
          if (entries.has(candidate)) found.add(candidate);
      }
    }
    // A computed document name can be any of them.
    if (/['"`]\.md['"`]|\*\.md\b|\}[^'"`\n]*\.md\b|\\\.md\b/i.test(source)) include(documents);
    nextFiles.set(name, found);
    return found;
  }
  // Files a runner or transport module uses beside its imports. Tests are left
  // out: they reach the runner only as suite names, and each suite has its own.
  function runtimeFiles(name) {
    if (runtime.has(name)) return runtime.get(name);
    const found = new Set(), source = text.get(name) ?? '', dir = path.posix.dirname(name);
    runtime.set(name, found);
    if (testFile.test(name)) return found;
    const near = value => [value, path.posix.join(dir, value), path.posix.join('scripts', value)].map(file => path.posix.normalize(file)).filter(file => entries.has(file));
    const namedFiles = source => [...source.matchAll(/[\w./-]*\w\.[a-zA-Z]\w*/g)].flatMap(([value]) => {
      const files = near(value);
      return files.length ? files : byName.get(path.posix.basename(value)) ?? [];
    }).concat([...source.matchAll(/['"`]([\w./-]+)['"`]/g)].flatMap(([, value]) => near(value)))
      .filter(file => !testFile.test(file) && !documentation.test(file));
    if (js.test(name)) for (const [, , value] of source.matchAll(/new URL\(\s*(['"`])([^'"`$]*)\1\s*,\s*import\.meta\.url/g)) {
      const target = path.posix.normalize(path.posix.join(dir, value)).replace(/\/$/, '');
      if (entries.has(target)) found.add(target);
      // `scripts` and the kit root are bases for names, which are followed above.
      else if (target !== '.' && target !== 'scripts') for (const file of under.get(target) ?? [target]) if (!documentation.test(file)) found.add(file);
    }
    if (!nameTables.has(name)) for (const file of namedFiles(source)) found.add(file);
    if (name.endsWith('.py')) for (const [, module] of source.matchAll(/(?:^|[;\n])\s*(?:from|import)\s+([\w.]+)/g))
      for (const file of [path.posix.join(dir, `${module}.py`), `scripts/res/${module}.py`]) if (entries.has(file)) found.add(file);
    for (const reference of computedReferences(name, source, text => namedFiles(text).length > 0)) {
      if (reviewedReferences.has(reference)) continue;
      unresolved.add(reference);
      for (const file of entries.keys()) if (!testFile.test(file) && !documentation.test(file)) found.add(file);
    }
    return found;
  }
  function closure(start, harness = false) {
    const id = JSON.stringify([start, harness]);
    if (closures.has(id)) return closures.get(id);
    const seen = new Set(), literals = new Set(), docs = new Set(), queue = [start];
    while (queue.length) {
      const name = queue.pop();
      if (documentation.test(name)) { docs.add(name); continue; }
      if (seen.has(name)) continue;
      seen.add(name);
      if (!entries.has(name)) {
        for (const candidate of under.get(name) ?? []) queue.push(candidate);
        continue;
      }
      const source = text.get(name) ?? '';
      if (harness) {
        // The coordinator executes the selected suite, not every fixture it
        // names in registry/splitting tables. Follow its code imports rather
        // than treating those tables or the transport's CLI examples as tests.
        for (const [, value] of source.matchAll(modulePath))
          queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(name), value)));
        for (const file of runtimeFiles(name)) queue.push(file);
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
      for (const file of references(name)) if (!seen.has(file)) queue.push(file);
    }
    const rows = names => [...names].sort().map(name => [name, entries.get(name) ?? 'missing']);
    const found = { files: rows(new Set([...seen, ...literals])), documents: rows(docs) };
    closures.set(id, found);
    return found;
  }
  const runner = closure(driver, true);
  const snapshots = new Map(suites.map(suite => {
    const place = suite.place ?? 'devbox';
    const harness = [runner, ...(placementInputs[place] ?? []).map(file => closure(file, true))];
    const own = closure(suite.source);
    const inputs = [...new Map([...harness, own].flatMap(found => found.files).map(row => [row[0], row])).values()]
      .filter(([file]) => !documentation.test(file)).sort((a, b) => a[0].localeCompare(b[0]));
    const contract = { version: 3, suite: suite.name, source: suite.source, args: suite.args,
      overrides: suite.overrides ?? {}, timeout: suite.timeout ?? null, platform: place,
      node: process.version, inputs };
    return [suite.name, { fingerprint: hash(JSON.stringify(contract)), place: contract.platform, inputs,
      documents: hash(JSON.stringify([...new Map([...harness, own].flatMap(found => found.documents))].sort((a, b) => a[0].localeCompare(b[0])))) }];
  }));
  snapshots.unresolved = [...unresolved].sort();
  return snapshots;
}

export function passingRemoteRow(row) {
  return row?.pass === true && row.exit === 0 && !row.error && !row.signal &&
    ['devbox', 'mini2'].includes(row.place) && !['NOT RUN', 'FLAKY-SHARD', 'FLAKE'].includes(row.status);
}

export function failedRemoteRow(row) {
  return row?.pass === false && ['devbox', 'mini2'].includes(row.place) && !row.signal &&
    !['NOT RUN', 'INFRA RETRYABLE', 'REUSED'].includes(row.status) &&
    (row.exit === null && row.error === 'ETIMEDOUT' || Number.isInteger(row.exit) && row.exit !== 0 && !row.error);
}

export const landingReceiptDirectory = shared => path.join(shared, 'kit-landings/receipts');
const failureFile = (directory, fingerprint) => path.join(`${path.resolve(directory)}-failed`, `${fingerprint}.json`);

// A suite that failed on these exact inputs is flaky even if another run passes.
// Its passing receipts stay unusable until an input changes.
export function saveSuiteFailures(directory, revision, snapshots, rows) {
  let saved = 0;
  for (const row of rows) {
    const snapshot = snapshots.get(row.file);
    if (!snapshot || snapshot.place !== row.place || !failedRemoteRow(row)) continue;
    const file = failureFile(directory, snapshot.fingerprint);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    replaceRegularFile(file, JSON.stringify({ version: 1, suite: row.file, revision, fingerprint: snapshot.fingerprint, exit: row.exit, error: row.error ?? null }) + '\n');
    saved++;
  }
  return saved;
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
    if (receipt.version !== 1 || !snapshot || reused.has(receipt.suite) || snapshot.fingerprint !== receipt.fingerprint || snapshot.documents !== receipt.documents || snapshot.place !== receipt.result?.place ||
        !/^[a-f0-9]{40,64}$/.test(receipt.revision ?? '') || !passingRemoteRow(receipt.result) || receipt.result.file !== receipt.suite) continue;
    if (fs.existsSync(failureFile(directory, snapshot.fingerprint))) continue;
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

// The newest commit on base's first-parent line where the suite has a recorded
// pass, and the commits after it, newest first. Reads receipts; runs nothing.
export function lastRecordedPass(directory, root, base, suite) {
  const passed = new Set();
  for (const name of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
    if (!receiptName.test(name)) continue;
    try {
      const receipt = JSON.parse(readRegularFile(path.join(directory, name)));
      if (receipt.suite === suite && passingRemoteRow(receipt.result)) passed.add(receipt.revision);
    } catch { /* An unreadable receipt proves nothing. */ }
  }
  const line = git(root, 'rev-list', '--first-parent', '--max-count=50', base).split('\n');
  const at = line.findIndex(sha => passed.has(sha));
  return at < 0 ? null : { revision: line[at], since: line.slice(0, at) };
}

export function saveSuiteReceipts(directory, revision, snapshots, rows, subjects = []) {
  const files = [];
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const row of rows) {
    const snapshot = snapshots.get(row.file);
    if (!snapshot || snapshot.place !== row.place || row.status === 'REUSED' || !passingRemoteRow(row)) continue;
    const result = { file: row.file, pass: true, exit: 0, error: null, place: row.place, durationSec: row.durationSec,
      ...(Number.isFinite(row.peakRssBytes) && row.peakRssBytes > 0 ? { peakRssBytes: row.peakRssBytes } : {}),
      ...(Number.isFinite(row.cpuCores) && row.cpuCores > 0 ? { cpuCores: row.cpuCores } : {}) };
    const raw = JSON.stringify({ version: 1, suite: row.file, revision, subjects, fingerprint: snapshot.fingerprint, documents: snapshot.documents, result }) + '\n';
    const file = path.join(directory, hash(raw) + '.json');
    try { replaceRegularFile(file, raw, { exclusive: true }); fs.chmodSync(file, 0o400); }
    catch (error) { if (error.code !== 'EEXIST' && !fs.existsSync(file)) throw error; }
    files.push(file);
  }
  return files;
}
