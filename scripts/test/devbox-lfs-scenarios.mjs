#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Real bundles and the runner's remote patch executor, with local fixture data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { snapshot, makeBundle, remoteScripts, parseArgs } from '../devbox-run.mjs';
import { makeSubmoduleFixture } from './devbox-submodule-fixture.mjs';
import { fileURLToPath } from 'node:url';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-lfs-'));
process.env.RULES_SHARED = path.join(temp, 'shared');
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_SYSTEM = '/dev/null';
delete process.env.GIT_CONFIG_PARAMETERS;
delete process.env.GIT_CONFIG_COUNT;
const git = (repo, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-C', repo, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const state = () => ({ children: new Set(), values: [] });
const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 4096\n';
const payload = Buffer.concat([Buffer.from('fixture image\0'), Buffer.alloc(4096, 37)]);
const clean = path.join(temp, 'clean.py');
fs.writeFileSync(clean, 'import sys\nsys.stdin.buffer.read()\nsys.stdout.write(' + JSON.stringify(pointer) + ')\n');
const upper = path.join(temp, 'upper.py');
fs.writeFileSync(upper, 'import sys\nsys.stdout.buffer.write(sys.stdin.buffer.read().upper())\n');
function fixture(name) {
  fs.mkdirSync(path.join(temp, name));
  const repo = fs.realpathSync(path.join(temp, name));
  git(repo, 'init', '-q');
  git(repo, 'config', 'filter.lfs.clean', `python3 '${clean}'`);
  git(repo, 'config', 'filter.lfs.required', 'true');
  git(repo, 'config', 'filter.upper.clean', `python3 '${upper}'`);
  fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs\n*.txt filter=upper\n');
  fs.writeFileSync(path.join(repo, 'image.bin'), payload);
  fs.writeFileSync(path.join(repo, 'normal.txt'), 'initial\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'fixture');
  assert.equal(git(repo, 'show', 'HEAD:image.bin') + '\n', pointer);
  return repo;
}
async function take(repo, ref = 'worktree', extra = {}) {
  const scratch = fs.mkdtempSync(path.join(temp, 'snapshot-'));
  return snapshot({ repo, ref, project: 'lfs-fixture', submodules: false, ...extra }, scratch, state());
}
async function withWarnings(action) {
  const warn = console.warn, messages = [];
  console.warn = message => messages.push(message);
  try { return { value: await action(), messages }; }
  finally { console.warn = warn; }
}
async function delivered(transfer) {
  const remote = path.join(fs.mkdtempSync(path.join(temp, 'remote-')), 'checkout');
  const bundle = await makeBundle(transfer, [], state());
  execFileSync('git', ['clone', '-q', '-b', 'export', bundle, remote], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (transfer.patchFile && fs.statSync(transfer.patchFile).size) execFileSync('python3', ['-c', remoteScripts.patch,
    Buffer.from(JSON.stringify({ workspace: remote })).toString('base64')],
  { input: fs.readFileSync(transfer.patchFile), stdio: ['pipe', 'pipe', 'pipe'] });
  if (transfer.extra) execFileSync('tar', ['-xf', transfer.extra, '-C', remote]);
  return remote;
}
async function concurrentSnapshots() {
  const repo = path.join(temp, 'parallel-source'), module = path.join(temp, 'large-module');
  for (const dir of [repo, module]) { fs.mkdirSync(dir); git(dir, 'init', '-q'); }
  for (let i = 0; i < 4096; i++) fs.writeFileSync(path.join(module, `file-${i}.txt`), `fixture ${i}\n`);
  git(module, 'add', '.'); git(module, 'commit', '-qm', 'large tracked tree');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', module, 'engine');
  fs.writeFileSync(path.join(repo, 'source.txt'), 'initial\n');
  git(repo, 'add', 'source.txt'); git(repo, 'commit', '-qm', 'parent fixture');
  const worktrees = Array.from({ length: 12 }, (_, i) => {
    const dir = path.join(temp, `parallel-${i}`);
    git(repo, 'worktree', 'add', '-q', '--detach', dir, 'HEAD');
    git(dir, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
    fs.writeFileSync(path.join(dir, 'engine', 'file-42.txt'), 'unshipped edit\n');
    if (i % 3 === 1) fs.writeFileSync(path.join(dir, 'source.txt'), 'tracked edit\n');
    if (i % 3 === 2) fs.writeFileSync(path.join(dir, 'extra.txt'), 'untracked edit\n');
    return fs.realpathSync(dir);
  });
  const trace = path.resolve(temp, 'snapshot-trace.jsonl');
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  let results;
  try {
    results = await Promise.all(worktrees.map(dir => take(dir)));
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
  const exact = await take(worktrees[0], 'HEAD');
  for (const [i, result] of results.entries()) {
    assert.equal(result.commit, exact.commit);
    assert.equal(result.mode, i % 3 === 0 ? exact.mode : 'worktree');
    assert.equal(Boolean(result.patchFile), i % 3 === 1);
    assert.equal(Boolean(result.extra), i % 3 === 2);
    if (result.patchFile) assert.match(fs.readFileSync(result.patchFile, 'utf8'), /\+tracked edit/);
  }
  const events = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.filter(e => e.event === 'start' && e.argv.includes('--binary')).length, 4,
    'only snapshots with tracked edits invoke binary diff');
  assert.ok(!events.some(e => e.event === 'child_start' && e.argv?.includes('status')),
    'neither change detection, source scans nor patch generation runs submodule status');
  console.log('PASS 12 concurrent clean/dirty worktree snapshots skip submodule scans and clean worktrees use HEAD');
}

try {
  await concurrentSnapshots();
  const repo = fixture('hydrated');
  const config = fs.readFileSync(path.join(repo, '.git/config'));
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  assert.equal(git(repo, 'diff', '--binary', 'HEAD'), '', 'baseline clean filter hides hydrated bytes');
  const hydratedOnly = await take(repo);
  assert.equal(hydratedOnly.mode, 'worktree');
  assert.ok(hydratedOnly.patchFile, 'hydrated bytes are a transferable change even on a Git-clean worktree');
  fs.writeFileSync(path.join(repo, 'normal.txt'), 'edited\n');
  fs.writeFileSync(path.join(repo, 'new image.bin'), payload);
  const transfer = await take(repo);
  const remote = await delivered(transfer);
  assert.deepEqual(fs.readFileSync(path.join(remote, 'image.bin')), payload);
  assert.deepEqual(fs.readFileSync(path.join(remote, 'new image.bin')), payload);
  assert.equal(fs.readFileSync(path.join(remote, 'normal.txt'), 'utf8'), 'EDITED\n', 'other clean filters still run');
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git/config')), config);
  assert.deepEqual(fs.readFileSync(path.join(repo, '.git/index')), index);
  console.log('PASS hydrated tracked/untracked bytes arrive; non-LFS filter and source config/index preserved');

  fs.writeFileSync(path.join(repo, 'image.bin'), pointer);
  fs.writeFileSync(path.join(repo, 'new image.bin'), pointer);
  await assert.rejects(take(repo), error => /unhydrated Git LFS pointer/.test(error.message) &&
    error.message.includes('image.bin') && error.message.includes('new image.bin'));
  console.log('PASS worktree pointers refused with paths');

  fs.unlinkSync(path.join(repo, 'image.bin'));
  fs.unlinkSync(path.join(repo, 'new image.bin'));
  const deleted = await delivered(await take(repo));
  assert.equal(fs.existsSync(path.join(deleted, 'image.bin')), false);
  console.log('PASS deleted LFS path does not block worktree transfer');

  // Committed LFS blobs are always pointer text: exact refs ship them as before, with a warning naming the paths.
  for (const ref of ['HEAD', git(repo, 'rev-parse', 'HEAD')]) {
    const exact = await withWarnings(() => take(repo, ref));
    assert.ok(exact.messages.some(message => message.includes('Git LFS pointer text in') && message.includes('image.bin') && message.includes('--ref worktree')));
    assert.equal(fs.readFileSync(path.join(await delivered(exact.value), 'image.bin'), 'utf8'), pointer);
  }
  console.log('PASS HEAD and pinned refs transfer committed pointer text with a warning');

  const required = fixture('required-process');
  const processDriver = path.join(temp, 'process.py');
  fs.writeFileSync(processDriver, 'raise RuntimeError("fixture process filter must stay disabled")\n');
  git(required, 'config', 'filter.lfs.process', `python3 '${processDriver}'`);
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'filter.upper.clean';
  process.env.GIT_CONFIG_VALUE_0 = `python3 '${upper}'`;
  process.env.GIT_CONFIG_PARAMETERS = `'filter.lfs.process=python3 ${processDriver}'`;
  fs.writeFileSync(path.join(required, 'normal.txt'), 'scoped\n');
  const staged = await take(required);
  assert.equal(process.env.GIT_CONFIG_COUNT, '1');
  assert.equal(process.env.GIT_CONFIG_PARAMETERS, `'filter.lfs.process=python3 ${processDriver}'`);
  delete process.env.GIT_CONFIG_COUNT;
  delete process.env.GIT_CONFIG_KEY_0;
  delete process.env.GIT_CONFIG_VALUE_0;
  delete process.env.GIT_CONFIG_PARAMETERS;
  const stagedRemote = await delivered(staged);
  assert.deepEqual(fs.readFileSync(path.join(stagedRemote, 'image.bin')), payload);
  assert.equal(fs.readFileSync(path.join(stagedRemote, 'normal.txt'), 'utf8'), 'SCOPED\n');
  console.log('PASS required LFS process disabled; inherited non-LFS command config preserved');

  const many = fixture('bounded');
  for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(many, `pointer-${String(i).padStart(2, '0')}.bin`), pointer);
  await assert.rejects(take(many), error => error.message.includes('pointer-00.bin') &&
    error.message.includes('pointer-19.bin') && !error.message.includes('pointer-20.bin') && error.message.includes('(and 5 more)'));
  console.log('PASS pointer diagnostics bounded to 20 paths with remainder');

  const added = fixture('staged-addition');
  fs.writeFileSync(path.join(added, 'staged.bin'), payload);
  git(added, 'add', 'staged.bin');
  const addedRemote = await delivered(await take(added));
  assert.deepEqual(fs.readFileSync(path.join(addedRemote, 'staged.bin')), payload);
  console.log('PASS staged LFS additions arrive as content');

  const sparse = fixture('sparse');
  fs.mkdirSync(path.join(sparse, 'assets'));
  fs.writeFileSync(path.join(sparse, 'assets/outside.bin'), payload);
  git(sparse, '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'add', 'assets/outside.bin');
  git(sparse, 'commit', '-qm', 'raw sparse content');
  const rawLfs = ['-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false'];
  git(sparse, ...rawLfs, 'sparse-checkout', 'init', '--cone', '--sparse-index');
  git(sparse, ...rawLfs, 'sparse-checkout', 'set', 'src');
  // The fake clean driver can leave raw fixture content marked dirty during
  // sparse setup. Establish the reviewer's absent, skip-worktree state explicitly.
  git(sparse, 'update-index', '--skip-worktree', 'assets/outside.bin');
  if (fs.existsSync(path.join(sparse, 'assets/outside.bin'))) fs.unlinkSync(path.join(sparse, 'assets/outside.bin'));
  fs.writeFileSync(path.join(sparse, 'image.bin'), payload);
  assert.equal(fs.existsSync(path.join(sparse, 'assets/outside.bin')), false);
  assert.equal(git(sparse, 'ls-files', '-v', '--', 'assets/outside.bin'), 'S assets/outside.bin');
  const sparseIndex = fs.readFileSync(path.join(sparse, '.git/index'));
  const sparseRemote = await delivered(await take(sparse));
  assert.deepEqual(fs.readFileSync(path.join(sparseRemote, 'assets/outside.bin')), payload, 'sparse LFS file must not be deleted');
  assert.deepEqual(fs.readFileSync(path.join(sparse, '.git/index')), sparseIndex);
  console.log('PASS sparse skip-worktree LFS content preserved without a deletion patch');

  for (const flags of [['--assume-unchanged'], ['--skip-worktree', '--assume-unchanged']]) {
    const hidden = fixture('hidden-' + flags.length);
    for (const flag of flags) git(hidden, 'update-index', flag, 'image.bin');
    fs.writeFileSync(path.join(hidden, 'image.bin'), 'hidden edits\n');
    const tag = flags.length === 1 ? 'h' : 's';
    assert.equal(git(hidden, 'ls-files', '-v', '--', 'image.bin'), tag + ' image.bin');
    const hiddenIndex = fs.readFileSync(path.join(hidden, '.git/index'));
    const hiddenTransfer = await withWarnings(() => take(hidden));
    const hiddenRemote = await delivered(hiddenTransfer.value);
    assert.equal(fs.readFileSync(path.join(hiddenRemote, 'image.bin'), 'utf8'), pointer, 'hidden edits must not be transferred');
    assert.deepEqual(fs.readFileSync(path.join(hidden, '.git/index')), hiddenIndex);
    assert.equal(hiddenTransfer.value.lfsPointers.ignored.count, 1);
    assert.ok(hiddenTransfer.messages.some(message => message.includes('skip-worktree/assume-unchanged')));
  }
  console.log('PASS assume-unchanged and combined index flags keep hidden edits out of transfer');

  const legacy = fixture('legacy');
  const oldPointer = pointer.replace('git-lfs.github.com', 'hawser.github.com');
  fs.writeFileSync(path.join(legacy, 'image.bin'), oldPointer);
  git(legacy, '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', 'add', 'image.bin');
  git(legacy, 'commit', '-qm', 'intentional legacy pointer');
  await assert.rejects(take(legacy, 'worktree'), /unhydrated Git LFS pointer/);
  for (const ref of ['worktree']) {
    const allowed = await withWarnings(() => take(legacy, ref, { allowLfsPointers: true }));
    assert.equal(allowed.value.allowLfsPointers, true);
    assert.equal(allowed.value.lfsPointers.count, 1);
    assert.ok(allowed.messages.some(message => message.includes('--allow-lfs-pointers')));
    const allowedRemote = await delivered(allowed.value);
    assert.equal(fs.readFileSync(path.join(allowedRemote, 'image.bin'), 'utf8'), oldPointer);
  }
  const cli = ['--repo', legacy, '--task', 'fixture', '--', 'true'];
  assert.equal(parseArgs(cli).allowLfsPointers, false);
  assert.equal(parseArgs(['--allow-lfs-pointers', ...cli]).allowLfsPointers, true);
  console.log('PASS legacy pointers refused by default; explicit pointer opt-out preserves intentional text');

  const modules = makeSubmoduleFixture(path.join(temp, 'modules'));
  const engine = path.join(modules.repo, 'engine');
  git(engine, 'config', 'filter.lfs.clean', `python3 '${clean}'`);
  fs.writeFileSync(path.join(engine, '.gitattributes'), '*.bin filter=lfs\n');
  fs.writeFileSync(path.join(engine, 'image.bin'), payload);
  git(engine, 'add', '.gitattributes', 'image.bin'); git(engine, 'commit', '-qm', 'module LFS content');
  const nested = path.join(engine, 'nested');
  git(nested, 'config', 'filter.lfs.clean', `python3 '${clean}'`);
  fs.writeFileSync(path.join(nested, '.gitattributes'), '*.bin filter=lfs\n');
  fs.writeFileSync(path.join(nested, 'legacy.bin'), oldPointer);
  git(nested, ...rawLfs, 'add', '.gitattributes', 'legacy.bin'); git(nested, 'commit', '-qm', 'nested legacy LFS pointer');
  git(engine, 'add', 'nested'); git(engine, 'commit', '-qm', 'pin nested LFS module');
  git(modules.repo, 'add', 'engine'); git(modules.repo, 'commit', '-qm', 'pin LFS module');
  const warned = await withWarnings(() => take(fs.realpathSync(modules.repo), 'worktree', { submodules: true }));
  const module = warned.value.modules.find(row => row.relative === 'engine' && !row.parent);
  assert.equal(module.lfsPointers.count, 1);
  assert.ok(warned.messages.some(message => message.includes('pinned submodule "engine"') && message.includes('image.bin') && !message.includes('--ref worktree')));
  assert.equal(fs.readFileSync(path.join(await delivered(module), 'image.bin'), 'utf8'), pointer);
  const nestedModule = warned.value.modules.find(row => row.relative === 'nested' && row.parent === 'engine');
  assert.equal(nestedModule.lfsPointers.count, 1);
  assert.ok(warned.messages.some(message => message.includes('pinned submodule "engine/nested"') && message.includes('legacy.bin') && !message.includes('--ref worktree')));
  assert.equal(fs.readFileSync(path.join(await delivered(nestedModule), 'legacy.bin'), 'utf8'), oldPointer);
  console.log('PASS pinned and nested LFS submodules transfer with paths and submodule-specific warnings');

  for (const count of ['', '-1', '1.5', 'bad', '1e2', ' 1', '9007199254740991']) {
    process.env.GIT_CONFIG_COUNT = count;
    try { await assert.rejects(take(added), /invalid GIT_CONFIG_COUNT/); }
    finally { delete process.env.GIT_CONFIG_COUNT; }
  }
  console.log('PASS malformed GIT_CONFIG_COUNT refused before snapshot commands');

  const checkScript = fileURLToPath(new URL('../lib/devbox-lfs-check.py', import.meta.url));
  const outside = path.join(temp, 'outside'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'image.bin'), pointer);
  fs.mkdirSync(path.join(added, 'folder'));
  fs.symlinkSync(outside, path.join(added, 'folder/link'));
  const blocked = spawnSync('python3', [checkScript, added, 'HEAD', 'worktree'],
    { input: JSON.stringify({ files: ['folder/link/image.bin'] }), encoding: 'utf8' });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /refuses symlink or invalid parent path: folder\/link\/image.bin/);
  const escaped = spawnSync('python3', [checkScript, added, 'HEAD', 'worktree'],
    { input: JSON.stringify({ files: ['../outside/image.bin'] }), encoding: 'utf8' });
  assert.notEqual(escaped.status, 0);
  assert.match(escaped.stderr, /refuses path outside repository/);
  console.log('PASS pointer reads stay inside repository through directory descriptors');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
