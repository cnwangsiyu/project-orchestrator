import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileDigest } from './devbox-artifacts.mjs';
import { transferFindings } from './devbox-transfer-check.mjs';
import { checkedLogStat, inspectLogMask } from './log-redaction.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const oid = /^[0-9a-f]{40}$/;
const sha256 = /^[0-9a-f]{64}$/;
const edit = /^slot-edits\/[a-f0-9]{16}-[a-f0-9]{32}\.(?:patch|index\.patch|untracked\.zlist|json)$/;
const receipt = /^(?:done|group|owner|usage|units|data-cleanup|scope|tmpdir)\.json$/;
const maxBytes = 32 * 1024 * 1024;
const hotSeconds = 24 * 60 * 60;
const evidenceRepo = 'code.byted.org/wangsiyu.chris/devbox-archive';
const evidenceRef = 'refs/heads/runs';
const sshUrl = origin => `git@${origin.replace('/', ':')}.git`;
const evidenceReason = name => name === 'output.log' ? 'run-log-independent-of-code-state'
  : name.endsWith('.patch') ? 'screened-patch-without-verified-git-replay'
  : name.endsWith('.zlist') ? 'untracked-name-inventory'
  : edit.test(name) ? 'slot-capture-provenance' : 'runner-control-receipt';

// A store can be keyed by project instead of origin. Never infer its origin from
// the new run; use only the previous checkout's captured, validated identity.
export function companyOrigin(value) {
  if (typeof value !== 'string') return null;
  const match = /^(?:git@code\.byted\.org:|ssh:\/\/git@code\.byted\.org\/|https:\/\/code\.byted\.org\/|code\.byted\.org\/)((?![.-])[\w.-]+(?:\/(?![.-])[\w.-]+)+)$/.exec(value);
  return match ? `code.byted.org/${match[1].replace(/\.git$/, '')}` : null;
}

export function coldArchiveConfig(shared) {
  const file = path.join(shared, 'devbox-cold-archive.json');
  let value;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > 16384 || st.mode & 0o022) throw Error('unsafe cold archive config');
      value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally { fs.closeSync(fd); }
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (value?.version !== 1 || !Array.isArray(value.projects) || !value.projects.every(p => /^[\w.-]+$/.test(p)) || typeof value.git !== 'boolean'
      || value.allProjects !== undefined && typeof value.allProjects !== 'boolean') throw Error('invalid cold archive config');
  if (typeof value.evidence !== 'boolean' || Object.hasOwn(value, 'tos')) throw Error('invalid cold archive destination config');
  return { projects: value.projects, ...(value.allProjects ? { allProjects: true } : {}), git: value.git, evidence: value.evidence };
}

function checked(result, phase) {
  // Never print unscreened Git/TOS command output (which may contain signed URLs,
  // patch excerpts, or sensitive paths). The phase alone is enough to fail closed.
  if (result.code !== 0) {
    const hints = [/shallow update not allowed/i, /non-fast-forward/i, /pre-receive hook declined/i,
      /LFS objects are missing/i, /invalid author email/i, /permission denied/i, /protected branch/i];
    const hint = hints.find(pattern => pattern.test(result.stderr || ''))?.source;
    throw Error(`${phase} failed (exit ${result.code}${hint ? `; ${hint}` : ''})`);
  }
  return result;
}

function validatePlan(plan, run) {
  if (plan?.run !== run || !Array.isArray(plan.files) || plan.files.length > 128) throw Error('invalid cold archive plan');
  const names = new Set();
  for (const file of plan.files) {
    const { name, size, digest } = file;
    if (!(name === 'output.log' || receipt.test(name) || edit.test(name)) || names.has(name)
        || !Number.isSafeInteger(size) || size < 0 || size > maxBytes || !sha256.test(digest)) throw Error('invalid cold archive file');
    names.add(name);
  }
  if (plan.files.reduce((bytes, file) => bytes + file.size, 0) > maxBytes) throw Error('cold archive exceeds staged transfer limit');
  return plan.files;
}

const forbiddenPath = /(?:^|\/)(?:\.git|\.data|\.env(?:\.[^/]*)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.ssh|\.aws|\.kube|local\.properties|node_modules|build|dist|DerivedData)(?:\/|$)|\.(?:pem|key|pfx|p12|keystore|apk|ipa)$/i;
const codePath = /(?:^|\/)(?:Makefile|Dockerfile|CMakeLists\.txt|README|LICENSE)(?:\.[\w.-]+)?$|\.(?:[cm]?[jt]sx?|pyi?|rs|go|kt|kts|java|groovy|gradle|swift|[cmh](?:pp|xx)?|mm|sh|bash|zsh|md|txt|json|ya?ml|toml|xml|plist|css|scss|vue|html|sql|proto|cmake|rb|pl|ini|cfg|conf|patch)$/i;
const safePath = name => /^[\w./+@-]+$/.test(name) && !name.startsWith('/') && !name.split('/').some(p => !p || p === '.' || p === '..') && !forbiddenPath.test(name);
const utf8 = new TextDecoder('utf-8', { fatal: true });

async function inspectPatch(file, git) {
  const text = utf8.decode(fs.readFileSync(file));
  if (text.includes('\0') || transferFindings(text, { lineKeys: true }).length) throw Error('cold patch failed content screening');
  const result = await git(['-c', 'core.quotePath=false', 'apply', '--numstat', '-z', file], 'patch path inspection');
  const rows = result.stdout.split('\0');
  if (rows.pop() !== '' || !rows.length) throw Error('unrecognized cold patch');
  const paths = rows.map(row => {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(row);
    if (!match || !safePath(match[3])) throw Error('cold patch contains an unsafe or unsupported path');
    return { name: match[3], binary: match[1] === '-' || match[2] === '-' };
  });
  // Binary payloads are opaque to text screening. A raw binary patch needs a
  // separate screened intake, not an automatic Git or TOS upload.
  if (paths.some(p => p.binary)) throw Error('opaque binary patch requires reviewed intake');
  if (/^(?:old mode|new mode|new file mode|deleted file mode) (?:120000|160000)$|^[-+]Subproject commit /m.test(text))
    throw Error('cold patch touches a symbolic link or submodule pin');
  return paths.map(p => p.name);
}

function appendVerified(shared, rows) {
  if (!rows.length) return;
  const dir = path.join(shared, 'archive');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw Error('unsafe archive index directory');
  const fd = fs.openSync(path.join(dir, 'index.ndjson'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.mode & 0o022) throw Error('unsafe archive index');
    for (const row of rows) {
      const line = Buffer.from(JSON.stringify(row) + '\n');
      if (fs.writeSync(fd, line) !== line.length) throw Error('incomplete archive index write');
    }
    fs.fsyncSync(fd);
    const parent = fs.openSync(dir, fs.constants.O_RDONLY);
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  } finally { fs.closeSync(fd); }
}

async function prepareRepo(root, url, git) {
  await git(['init', '--bare', '--quiet', root], 'archive repo init');
  await git(['remote', 'add', 'origin', sshUrl(url)], 'archive origin setup');
  for (const args of [[], ['--push']]) {
    const actual = await git(['remote', 'get-url', ...args, 'origin'], 'archive origin readback');
    if (actual.stdout.trim() !== sshUrl(url)) throw Error('archive origin was rewritten');
  }
}

async function archiveCommit(git, tree, parent, message) {
  const identity = { GIT_AUTHOR_NAME: 'Devbox Archive', GIT_COMMITTER_NAME: 'Devbox Archive',
    GIT_AUTHOR_EMAIL: 'devbox-archive@localhost', GIT_COMMITTER_EMAIL: 'devbox-archive@localhost',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' };
  const commit = (await git(['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', parent, '-m', message],
    'archive commit', { extraEnv: identity })).stdout.trim();
  if (!oid.test(commit)) throw Error('invalid archive commit');
  return commit;
}

async function archiveGit({ root, url, run, host, base, entries, sameIndex, git, file, scope }) {
  const ref = `refs/heads/archive/devbox/${host}/${run}`;
  await prepareRepo(root, url, git);
  // Fetch the base directly from its destination. Never push a devbox-only
  // synthetic base (or its unreviewed ancestry) as a side effect of archiving.
  await git(['fetch', '--quiet', '--depth=1', '--no-tags', 'origin', base], 'archive base fetch', { timeout: 60000 });
  if ((await git(['rev-parse', 'FETCH_HEAD'], 'archive base readback')).stdout.trim() !== base) throw Error('archive base mismatch');
  const index = path.join(root, 'archive-index');
  const indexEnv = { GIT_INDEX_FILE: index };
  const indexGit = (args, label, options = {}) => git(args, label, { ...options, extraEnv: indexEnv });
  const lfs = new Map();
  const tree = async entry => {
    await indexGit(['read-tree', base], 'archive base index');
    if (entry) {
      await indexGit(['apply', '--cached', '--whitespace=nowarn', file(entry.name)], 'archive patch apply');
      const parity = `${file(entry.name)}.parity`;
      await indexGit(['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', base, '--'], 'archive diff parity', { outputFile: parity });
      if (await fileDigest(parity) !== entry.digest) throw Error('archive diff parity mismatch');
      for (const name of entry.paths) {
        const attr = (await indexGit(['check-attr', '--cached', 'filter', '--', name], 'source attributes readback')).stdout.trim();
        if (attr === `${name}: filter: lfs`) {
          const stat = await indexGit(['ls-files', '--stage', '--', name], 'LFS source path readback');
          if (!stat.stdout) continue; // Deletion, no new backing object.
          const size = (await indexGit(['cat-file', '-s', `:${name}`], 'LFS pointer size')).stdout.trim();
          if (!/^\d{1,3}$/.test(size) || Number(size) > 256) throw Error('non-pointer content on an LFS path');
          const pointer = (await indexGit(['show', `:${name}`], 'LFS source pointer')).stdout;
          const match = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)\n$/.exec(pointer);
          const objectSize = match && Number(match[2]);
          if (!match || !Number.isSafeInteger(objectSize) || objectSize > maxBytes) throw Error('unverified or oversized code-bound LFS object');
          lfs.set(match[1], { pointer, name, size: objectSize });
        } else if (!codePath.test(name)) throw Error('patch path is not ordinary code or a configured LFS asset');
      }
    }
    return (await indexGit(['write-tree'], 'archive tree write')).stdout.trim();
  };
  const staged = entries.find(f => f.name.endsWith('.index.patch'));
  const working = entries.find(f => !f.name.endsWith('.index.patch'));
  if (sameIndex && (staged || !working)) throw Error('invalid shared index/working patch');
  const finalTree = await tree(working);
  const stagedCommit = staged || sameIndex ? await archiveCommit(git, sameIndex ? finalTree : await tree(staged), base, `Devbox archive ${host}/${run} (index)`) : null;
  const tip = await archiveCommit(git, finalTree, stagedCommit || base, `Devbox archive ${host}/${run} (working tree)`);
  if (lfs.size) {
    await checkLfsEndpoint(git, url);
    for (const [digest, object] of lfs) await verifyLfs(git, file, scope, object.pointer, object.name, digest, object.size);
  }
  const expected = `${tip}\t${ref}`;
  const readback = async () => (await git(['ls-remote', '--refs', 'origin', ref], 'archive remote ref check')).stdout.trim();
  const exists = await readback();
  if (exists && exists !== expected) throw Error('archive ref already exists at a different commit');
  if (!exists) await git(['push', 'origin', `${tip}:${ref}`], 'archive ref push', { timeout: 60000 });
  if (await readback() !== expected) throw Error('archive ref verification mismatch');
  return { destination: `https://${url}`, ref, base, commit: tip, ...(stagedCommit ? { stagedCommit } : {}),
    ...(lfs.size ? { storage: 'repo-lfs', reason: 'code-bound-existing-lfs-assets', lfs: [...lfs].map(([sha256, value]) => ({ sha256, path: value.name, size: value.size })) }
      : { reason: 'ordinary-source-at-recorded-base', storage: 'git' }) };
}

const pointerText = (digest, size) => `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${size}\n`;

async function checkLfsEndpoint(git, url) {
  const result = await git(['lfs', 'env'], 'LFS endpoint readback');
  if (!result.stdout.split('\n').some(line => line.startsWith(`Endpoint=https://${url}.git/info/lfs (`)))
    throw Error('unexpected LFS endpoint');
}

async function verifyLfs(git, file, scope, pointer, objectPath, digest, size) {
  // Use a different, empty LFS cache. Reading the local clean-filter output
  // would prove only the pointer, not that Codebase serves its backing bytes.
  const restored = file('lfs-readback');
  const emptyCache = fs.mkdtempSync(file('empty-lfs-'));
  await git(['-c', `lfs.storage=${emptyCache}`, 'lfs', 'smudge', '--', objectPath], 'LFS remote object readback', {
    input: pointer, outputFile: restored, outputScope: scope, timeout: 90000
  });
  if (fs.statSync(restored).size !== size || await fileDigest(restored) !== digest) throw Error('LFS download size/SHA-256 mismatch');
}

async function archiveEvidence({ root, run, host, month, pending, git, file, exec, scope }) {
  const objectPath = `${host}/${month}/${run}.tar.zst`;
  const archive = file('run.tar.zst');
  const manifest = file('sha256.ndjson');
  fs.writeFileSync(manifest, pending.map(({ name, digest, size }) => JSON.stringify({ name, sha256: digest, size })).join('\n') + '\n', { mode: 0o600 });
  const pack = `import pathlib,sys,tarfile
base=pathlib.Path(sys.argv[1])
with tarfile.open(sys.argv[2],'w') as tar:
    for name in sys.argv[3:]:
        f=base/name; m=tarfile.TarInfo(name); m.mode=0o600; m.size=f.stat().st_size
        with f.open('rb') as src: tar.addfile(m,src)
`;
  await exec('python3', ['-c', pack, path.dirname(archive), file('run.tar'), 'sha256.ndjson', ...pending.map(f => f.name)], 'cold tar packaging');
  await exec('zstd', ['-q', '-o', archive, file('run.tar')], 'cold zstd compression');
  const archiveSha256 = await fileDigest(archive);
  const archiveSize = fs.statSync(archive).size;
  const pointer = pointerText(archiveSha256, archiveSize);
  const published = pending.map(({ name, size, digest }) => JSON.stringify({ host, run, path: name, size,
    sha256: digest, archiveSha256, archiveSize, destination: objectPath, reason: evidenceReason(name) })).join('\n') + '\n';
  const contentIndex = value => value.trim().split('\n').map(line => {
    const { reason, ...content } = JSON.parse(line);
    return JSON.stringify(content);
  }).join('\n');
  await prepareRepo(root, evidenceRepo, git);
  await checkLfsEndpoint(git, evidenceRepo);
  const readTip = async () => {
    const row = (await git(['ls-remote', '--refs', 'origin', evidenceRef], 'evidence branch lookup')).stdout.trim();
    const [tip, ref] = row.split('\t');
    if (!oid.test(tip) || ref !== evidenceRef) throw Error('evidence branch missing');
    return tip;
  };
  const blob = async (options, label) => (await git(['hash-object', '-w', '--stdin'], label, options)).stdout.trim();
  const indexGit = (args, label) => git(args, label, { extraEnv: { GIT_INDEX_FILE: file('evidence-index') } });
  let tip;
  for (let attempt = 0; attempt < 3; attempt++) {
    const base = await readTip();
    await git(['fetch', '--quiet', '--depth=1', '--no-tags', 'origin', base], 'evidence branch fetch', { timeout: 60000 });
    const entries = (await git(['ls-tree', base, '--', objectPath, `${objectPath}.ndjson`], 'evidence archive path readback')).stdout;
    if (entries) {
      const old = await git(['show', `${base}:${objectPath}`], 'existing LFS pointer readback');
      const oldIndex = await git(['show', `${base}:${objectPath}.ndjson`], 'existing LFS index readback');
      let sameMembers = false;
      try { sameMembers = contentIndex(oldIndex.stdout) === contentIndex(published); } catch { /* invalid existing index */ }
      if (old.stdout !== pointer || !sameMembers) throw Error('evidence run path already exists with different bytes');
      tip = base;
      break;
    }
    await indexGit(['read-tree', base], 'evidence base index');
    if ((await indexGit(['check-attr', '--cached', 'filter', '--', objectPath], 'LFS attributes readback')).stdout.trim() !== `${objectPath}: filter: lfs`)
      throw Error('evidence path is not configured for LFS');
    const clean = await git(['lfs', 'clean', '--', objectPath], 'LFS archive preparation', { inputFile: archive });
    if (clean.stdout !== pointer) throw Error('LFS archive pointer mismatch');
    const pointerBlob = await blob({ input: pointer }, 'evidence pointer blob');
    const manifestBlob = await blob({ input: published }, 'evidence index blob');
    await indexGit(['update-index', '--add', '--cacheinfo', `100644,${pointerBlob},${objectPath}`], 'evidence pointer index');
    await indexGit(['update-index', '--add', '--cacheinfo', `100644,${manifestBlob},${objectPath}.ndjson`], 'evidence payload index');
    const tree = (await indexGit(['write-tree'], 'evidence tree write')).stdout.trim();
    const commit = await archiveCommit(git, tree, base, `Archive devbox evidence ${host}/${run}`);
    await git(['lfs', 'push', '--object-id', 'origin', archiveSha256], 'LFS object push', { timeout: 90000 });
    try {
      await git(['push', 'origin', `${commit}:${evidenceRef}`], 'evidence ref push', { timeout: 60000 });
      if (await readTip() === commit) { tip = commit; break; }
    } catch (error) { if (await readTip() === base) throw error; }
  }
  if (!tip) throw Error('evidence branch advanced repeatedly');
  await verifyLfs(git, file, scope, pointer, objectPath, archiveSha256, archiveSize);
  return { destination: `https://${evidenceRepo}`, ref: evidenceRef, commit: tip, objectPath, archiveSha256, archiveSize,
    storage: 'git-lfs' };
}

export async function archiveRun({ shared, host, control, config, scope, scratch, ssh, runCommand, includeRows = false }) {
  const run = path.posix.basename(control);
  if (!uuid.test(run) || !/^[0-9.]+$/.test(host)) throw Error('invalid cold archive identity');
  const rawPlan = JSON.parse(checked(await ssh('cold-plan', { evidence: config.evidence }), 'cold archive plan').stdout);
  const plan = validatePlan(rawPlan, run);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(rawPlan.month)) throw Error('invalid cold archive month');
  if (!plan.length) return { indexed: 0 };
  const dir = fs.mkdtempSync(path.join(scratch, '.cold-archive-'));
  const file = name => path.join(dir, name);
  const verified = [], warnings = [];
  const exec = async (bin, args, label, opts) => checked(await runCommand(bin, args, opts), label);
  const git = repo => (args, label, opts) => exec('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'diff.algorithm=myers', '-c', 'core.quotePath=true', ...(repo && fs.existsSync(repo) ? [`--git-dir=${repo}`] : []), ...args], label, { outputScope: scope, ...opts });
  const record = (entries, dest) => {
    const verified_at = new Date().toISOString();
    for (const f of entries) verified.push({ path: `${control}/${f.name}`, name: f.name, host, size: f.size,
      sha256: f.digest, verified_at, ...dest, reason: dest.reason || evidenceReason(f.name) });
  };
  try {
    fs.mkdirSync(file('slot-edits'));
    const screened = [];
    for (const info of plan) {
      const { name, size, digest } = info;
      if (!config.evidence && (!config.git || !(name.endsWith('.patch') || edit.test(name) && name.endsWith('.json')))) continue;
      try {
        const target = file(name);
        checked(await ssh('cold-read', { name, size, digest }, { outputFile: target, outputScope: scope }), 'cold archive source read');
        if (name === 'output.log') {
          const mask = inspectLogMask(target, checkedLogStat(target));
          if (mask.masked || mask.fixedOnly || transferFindings(utf8.decode(fs.readFileSync(target)), { lineKeys: true }).length)
            throw Error('run log requires reviewed screening');
        }
        if (fs.statSync(target).size !== size || await fileDigest(target) !== digest) throw Error('cold archive source changed');
        if (name.endsWith('.patch')) info.paths = await inspectPatch(target, git(null));
        else if (name !== 'output.log' && !name.endsWith('.zlist') && transferFindings(utf8.decode(fs.readFileSync(target)), { lineKeys: true }).length)
          throw Error('cold archive receipt failed content screening');
        else if (name.endsWith('.zlist') && !utf8.decode(fs.readFileSync(target)).split('\0').filter(Boolean).every(safePath))
          throw Error('cold archive untracked-name list failed screening');
        screened.push(info);
      } catch (error) { warnings.push(error.message); }
    }
    const edits = screened.filter(f => f.name.endsWith('.patch'));
    if (config.git && edits.length) {
      try {
        const stem = edits[0].name.replace(/(?:\.index)?\.patch$/, '');
        const metadata = screened.find(f => f.name === `${stem}.json`);
        let meta;
        try { meta = metadata && JSON.parse(fs.readFileSync(file(metadata.name), 'utf8')); } catch { /* malformed provenance */ }
        const url = companyOrigin(meta?.origin);
        if (!url || meta.version !== 1 || !oid.test(meta.base) || meta.tree !== '.' || rawPlan.omittedPatch || edits.length > 2 ||
            plan.filter(f => f.name.endsWith('.patch')).length !== edits.length ||
            !edits.every(f => f.name === `${stem}.patch` || f.name === `${stem}.index.patch`)) throw Error('no single replayable source patch group');
        const root = file('git-store');
        const dest = await archiveGit({ root, url, run, host, base: meta.base, entries: edits, sameIndex: meta.sameIndex === true, git: git(root), file, scope });
        record(edits, dest);
      } catch (error) { warnings.push(error.message); }
    }
    const pending = screened.filter(f => !verified.some(row => row.name === f.name));
    if (config.evidence && pending.length) {
      try {
        const root = file('evidence-store');
        const dest = await archiveEvidence({ root, run, host, month: rawPlan.month, pending, git: git(root), file, exec, scope });
        record(pending, dest);
      } catch (error) { warnings.push(error.message); }
    }
    appendVerified(shared, verified);
    if (verified.length) checked(await ssh('cold-record', { entries: verified }), 'remote archive pointer');
    return { indexed: verified.length, remaining: plan.length - verified.length + (rawPlan.omitted || 0), warnings,
      ...(includeRows ? { archiveRows: verified } : {}) };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

export async function retireColdArchive({ shared, host, control, ssh, now = Date.now(), justVerified = false }) {
  const index = path.join(shared, 'archive', 'index.ndjson');
  let fd;
  try { fd = fs.openSync(index, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return { removedBytes: 0 }; throw error; }
  const expected = new Map();
  const retired = new Set();
  const parent = path.posix.dirname(control);
  const prefix = `${parent}/`;
  const cutoff = now - hotSeconds * 1000;
  const lines = createInterface({ input: fs.createReadStream(index, { fd }), crlfDelay: Infinity });
  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; } // An interrupted append does not confer retirement rights.
    if (row?.host !== host || typeof row.path !== 'string' || !row.path.startsWith(prefix) || !sha256.test(row.sha256)) continue;
    const key = `${row.path}:${row.sha256}`;
    if (row.event === 'retired') { retired.add(key); continue; }
    const verified = Date.parse(row.verified_at);
    if (['git', 'git-lfs', 'repo-lfs'].includes(row.storage) &&
        (justVerified ? row.path === `${control}/${row.name}` && verified >= now - 180000 && verified <= now : verified <= cutoff)) expected.set(key, row);
  }
  const runs = new Map();
  for (const [key, row] of expected) {
    if (retired.has(key) || !(row.name === 'output.log' || edit.test(row.name))) continue;
    const run = row.path.slice(prefix.length).split('/')[0];
    if (!uuid.test(run) || row.path !== `${parent}/${run}/${row.name}`) continue;
    if (!runs.has(run)) {
      if (runs.size >= 4) continue;
      runs.set(run, []);
    }
    runs.get(run).push(row);
  }
  let removedBytes = 0;
  for (const [run, entries] of runs) {
    // Bound each argument to the SSH/exec limits. Repeated sweeps advance via
    // the append-only local readback events, not by trusting a remote pointer.
    const batch = entries.slice(0, 32);
    const result = await ssh('cold-retire', { control: `${parent}/${run}`, entries: batch });
    if (result.code) continue;
    const retiredRows = JSON.parse(result.stdout);
    const journal = [];
    for (const { name, bytes } of retiredRows) {
      const row = batch.find(e => e.name === name);
      if (!row || !Number.isSafeInteger(bytes) || bytes < 0) continue;
      removedBytes += bytes;
      journal.push({ event: 'retired', path: row.path, host, sha256: row.sha256, removedBytes: bytes, readback_at: new Date(now).toISOString() });
    }
    appendVerified(shared, journal);
  }
  return { removedBytes };
}

export const coldArchivePython = fs.readFileSync(new URL('./devbox_slot_edit_store.py', import.meta.url), 'utf8') + String.raw`
import re, stat, hashlib, fcntl, tempfile
cold_uuid=re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
cold_edit=re.compile(r'slot-edits/[a-f0-9]{16}-[a-f0-9]{32}\.(?:patch|index\.patch|untracked\.zlist|json)')
cold_receipt=re.compile(r'(?:done|group|owner|usage|units|data-cleanup|scope|tmpdir)\.json')
cold_max=${maxBytes}
cold_hot=${hotSeconds}

def cold_run(control):
    runs=pathlib.Path(d['root']).resolve()/'runs'
    ctl=pathlib.Path(control)
    if (runs.is_symlink() or not cold_uuid.fullmatch(ctl.name) or ctl.is_symlink()
        or not ctl.is_dir() or ctl.resolve()!=runs/ctl.name): raise RuntimeError('unsafe cold run')
    return ctl.resolve()

def cold_file(ctl,name):
    if not (name=='output.log' or cold_edit.fullmatch(name) or cold_receipt.fullmatch(name)):
        raise RuntimeError('unexpected cold archive filename')
    p=ctl/name
    if p.resolve()!=p: raise RuntimeError('cold archive symlink')
    return p

def cold_open(p,limit):
    fd=os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
    f=os.fdopen(fd,'rb'); st=os.fstat(fd)
    try:
        if (not stat.S_ISREG(st.st_mode) or st.st_size>limit or st.st_uid!=os.getuid()
                or (st.st_nlink!=1 and not slot_patch_link(p,st))):
            raise RuntimeError('cold archive requires a bounded regular file')
    except BaseException:
        f.close(); raise
    return f,st

def cold_read_json(p):
    f,_=cold_open(p,1024*1024)
    with f: return json.load(f)

def cold_inactive(ctl):
    # Normal run-end runs only after the runner's group cleanup readback. Never
    # infer a completed job from directory age or missing owner records alone.
    done=cold_read_json(cold_file(ctl,'done.json'))
    if done.get('gone') is not True or done.get('run')!=ctl.name: raise RuntimeError('run is not terminal')
    for name in ['owner.json','group.json']:
        row=cold_read_json(cold_file(ctl,name))
        pid=row.get('pid'); start=row.get('start')
        if row.get('run')!=ctl.name or type(pid)!=int or pid<1 or not isinstance(start,str) or not start.isdecimal():
            raise RuntimeError('invalid runner process identity')
        try:
            fields=pathlib.Path('/proc/'+str(pid)+'/stat').read_text().rsplit(')',1)[1].split()
            if fields[0]!='Z' and fields[19]==start: raise RuntimeError('run is still active')
        except FileNotFoundError: pass

def cold_digest(f):
    h=hashlib.sha256()
    for part in iter(lambda:f.read(1024*1024),b''): h.update(part)
    return h.hexdigest()

def cold_plan(ctl):
    cold_inactive(ctl)
    files=[]; remaining=cold_max; omitted=[]
    folder=ctl/'slot-edits'
    if folder.is_symlink(): raise RuntimeError('cold archive symlink')
    names=sorted('slot-edits/'+f.name for f in folder.iterdir()) if folder.is_dir() else []
    names+=['output.log']+sorted(f.name for f in ctl.iterdir() if cold_receipt.fullmatch(f.name))
    for name in names:
        if not d.get('evidence') and not (cold_edit.fullmatch(name) and name.endswith(('.patch','.json'))): continue
        if not cold_edit.fullmatch(name) and name not in ('output.log',) and not cold_receipt.fullmatch(name): continue
        p=cold_file(ctl,name)
        try: st=p.lstat()
        except FileNotFoundError: continue
        if len(files)>=128 or st.st_size>remaining:
            omitted.append(name); continue
        f,st=cold_open(p,remaining)
        with f:
            digest=cold_digest(f)
            slot_patch_check(p,st,digest)
            files.append({'name':name,'size':st.st_size,'digest':digest})
        remaining-=st.st_size
    return {'run':ctl.name,'month':time.strftime('%Y-%m',time.gmtime((ctl/'done.json').stat().st_mtime)),
            'files':files,'omitted':len(omitted),'omittedPatch':any(n.endswith('.patch') for n in omitted)}

def cold_send(ctl):
    cold_inactive(ctl)
    p=cold_file(ctl,d['name']); f,st=cold_open(p,cold_max)
    with f:
        if st.st_size!=d['size'] or cold_digest(f)!=d['digest']: raise RuntimeError('cold archive changed')
        slot_patch_check(p,st,d['digest'])
        f.seek(0)
        import shutil
        shutil.copyfileobj(f,sys.stdout.buffer,1024*1024)

def cold_lock(ctl):
    fd=os.open(ctl/'.cold-archive.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    lock=os.fdopen(fd,'rb'); st=os.fstat(fd)
    try:
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1: raise RuntimeError('unsafe cold archive lock')
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        return lock
    except BaseException:
        lock.close(); raise

def cold_record(ctl):
    with cold_lock(ctl):
        cold_inactive(ctl)
        rows={}; pointer=ctl/'cold-archive.json'
        if pointer.exists() or pointer.is_symlink():
            rows={row['name']:row for row in cold_read_json(pointer)['entries']}
        for row in d['entries']:
            p=cold_file(ctl,row['name']); f,st=cold_open(p,cold_max)
            with f:
                if row['size']!=st.st_size or row['sha256']!=cold_digest(f): raise RuntimeError('cold archive changed before recording')
                slot_patch_check(p,st,row['sha256'])
            rows[row['name']]=row
        with tempfile.NamedTemporaryFile(mode='w',dir=ctl,delete=False) as tmp:
            try:
                json.dump({'version':1,'run':ctl.name,'entries':list(rows.values())},tmp)
                tmp.flush(); os.fsync(tmp.fileno()); os.replace(tmp.name,pointer)
            finally:
                pathlib.Path(tmp.name).unlink(missing_ok=True)
        parent=os.open(ctl,os.O_RDONLY|os.O_DIRECTORY)
        try: os.fsync(parent)
        finally: os.close(parent)

def cold_retire(ctl,expected,cutoff):
    removed=[]
    with cold_lock(ctl):
        cold_inactive(ctl)
        if (ctl/'done.json').stat().st_mtime>cutoff: return removed
        record=cold_read_json(ctl/'cold-archive.json')
        if record.get('version')!=1 or record.get('run')!=ctl.name: raise RuntimeError('invalid cold archive pointer')
        for row in record['entries']:
            name=row['name']
            if not (name=='output.log' or cold_edit.fullmatch(name)) or row not in expected: continue
            p=cold_file(ctl,name)
            try: f,st=cold_open(p,cold_max)
            except FileNotFoundError:
                removed.append({'name':name,'bytes':0}); continue
            with f:
                if st.st_mtime>cutoff or st.st_size!=row['size'] or cold_digest(f)!=row['sha256']: continue
                if not os.path.samestat(st,p.lstat()) or st.st_ctime_ns!=os.fstat(f.fileno()).st_ctime_ns: continue
                released=slot_patch_unlink(p,st,row['sha256'])
            if p.exists() or p.is_symlink(): raise RuntimeError('cold source unlink not verified')
            slot_patch_sync(p.parent)
            removed.append({'name':name,'bytes':released})
    return removed
`;

export const coldRemoteOps = {
  'cold-plan': `print(json.dumps(cold_plan(cold_run(d['control']))))`,
  'cold-read': `cold_send(cold_run(d['control']))`,
  'cold-record': `cold_record(cold_run(d['control']))`,
  'cold-retire': `print(json.dumps(cold_retire(cold_run(d['control']),d['entries'],time.time()-cold_hot)))`,
};
