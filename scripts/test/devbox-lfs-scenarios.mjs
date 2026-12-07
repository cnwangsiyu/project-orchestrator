#!/usr/bin/env node
// Real bundles and the runner's remote patch executor, with local fixture data only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { snapshot, makeBundle, remoteScripts } from '../devbox-run.mjs';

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
async function take(repo, ref = 'worktree') {
  const scratch = fs.mkdtempSync(path.join(temp, 'snapshot-'));
  return snapshot({ repo, ref, project: 'lfs-fixture', submodules: false }, scratch, state());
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
try {
  const repo = fixture('hydrated');
  const config = fs.readFileSync(path.join(repo, '.git/config'));
  const index = fs.readFileSync(path.join(repo, '.git/index'));
  assert.equal(git(repo, 'diff', '--binary', 'HEAD'), '', 'baseline clean filter hides hydrated bytes');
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

  for (const ref of ['HEAD', git(repo, 'rev-parse', 'HEAD')]) {
    await assert.rejects(take(repo, ref), error => /unhydrated Git LFS pointer/.test(error.message) && error.message.includes('image.bin'));
  }
  console.log('PASS HEAD and pinned refs refuse pointer blobs even when local bytes differ');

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
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
