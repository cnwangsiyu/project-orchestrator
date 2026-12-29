#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Real Git repositories left inside a slot checkout, cleaned by the real remote checkout code.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { remoteScripts } from '../devbox-run.mjs';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-slot-nested-')));
const env = { PATH: process.env.PATH, HOME: temp, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const slot = 'devbox-cn-1';
let count = 0;

function fixture() {
  const root = path.join(temp, `case-${++count}`, 'devbox-run'), store = 'id-123456';
  const source = path.join(path.dirname(root), 'source'), repository = path.join(root, 'repos/fixture', store);
  const workspace = path.join(root, 'wt/fixture', store, slot);
  for (const dir of [source, path.dirname(repository), path.join(root, 'runs')]) fs.mkdirSync(dir, { recursive: true });
  git(source, 'init', '-q');
  fs.mkdirSync(path.join(source, 'deps'));
  fs.writeFileSync(path.join(source, 'deps/tracked'), 'tracked\n'); fs.writeFileSync(path.join(source, '.gitignore'), 'build/\n');
  git(source, 'add', '.'); git(source, 'commit', '-qm', 'source');
  execFileSync('git', ['clone', '-q', '--bare', source, repository], { env });
  const f = { root, repository, workspace, commit: git(source, 'rev-parse', 'HEAD'), at: name => path.join(workspace, name) };
  f.checkout = (extra = {}) => {
    const control = path.join(root, 'runs', randomUUID()); fs.mkdirSync(control);
    const data = { root, workspace, repository, slot, control, commit: f.commit, untracked: [], modules: [], job: 'fixture/next', holder: 'next',
      runId: randomUUID(), previousOwner: { job: 'fixture/earlier', runId: 'earlier-run', holder: 'earlier' }, ...extra };
    const result = spawnSync('python3', ['-c', remoteScripts.checkout, Buffer.from(JSON.stringify(data)).toString('base64')], { env, encoding: 'utf8' });
    const records = result.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
    return { code: result.status, stderr: result.stderr, dirty: records.find(record => record.dirty)?.dirty, quarantine: records.find(record => record.quarantine)?.quarantine,
      nested: Object.fromEntries(records.flatMap(record => record.nested || []).map(row => [row.path, row])) };
  };
  f.ok = extra => { const result = f.checkout(extra); assert.equal(result.code, 0, result.stderr); assert.equal(git(workspace, 'status', '--porcelain'), ''); return result; };
  // A staged dependency: one commit that its remote also has, unless the case changes it.
  f.nest = (name, { url = 'git@code.example.invalid:fleet/dep.git', pushed = true } = {}) => {
    const repo = f.at(name); fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(repo, 'file'), 'content\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'dependency');
    if (url) git(repo, 'remote', 'add', 'origin', url);
    if (pushed) git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return repo;
  };
  f.ok();
  return f;
}
const quarantineOf = f => path.join(f.root, 'nested-quarantine');

try {
  {
    const f = fixture();
    // The reported case: several repositories, some with their tracked files already deleted.
    const engine = f.nest('tteffect/AmazingEngine'); fs.unlinkSync(path.join(engine, 'file'));
    for (const name of ['one', 'two', 'three']) f.nest('tteffect/Dependencies/' + name, { url: 'https://code.example.invalid/fleet/dep.git' });
    f.nest('deps/beside-tracked'); fs.mkdirSync(f.at('unborn')); git(f.at('unborn'), 'init', '-q');
    fs.writeFileSync(f.at('plain-leftover'), 'x');
    const { nested } = f.ok();
    assert.deepEqual(Object.keys(nested).sort(), ['deps/beside-tracked', 'tteffect/AmazingEngine', 'tteffect/Dependencies/one',
      'tteffect/Dependencies/three', 'tteffect/Dependencies/two', 'unborn']);
    for (const row of Object.values(nested)) assert.equal(row.action, 'removed', JSON.stringify(row));
    for (const name of ['tteffect', 'deps/beside-tracked', 'unborn', 'plain-leftover']) assert.ok(!fs.existsSync(f.at(name)), name);
    assert.equal(fs.readFileSync(f.at('deps/tracked'), 'utf8'), 'tracked\n');
    assert.ok(!fs.existsSync(quarantineOf(f)), 'nothing needed quarantine');
    console.log('PASS repositories whose commits are all on a network remote ref are removed and the slot is clean');
  }
  {
    const commit = (repo, text) => { fs.writeFileSync(path.join(repo, 'file'), text); git(repo, 'commit', '-qam', text); };
    const cases = {
      'local-commit': [{}, repo => commit(repo, 'only here')],
      edit: [{}, repo => fs.writeFileSync(path.join(repo, 'file'), 'edited')],
      staged: [{}, repo => { fs.writeFileSync(path.join(repo, 'file'), 'staged'); git(repo, 'add', '.'); fs.writeFileSync(path.join(repo, 'file'), 'content\n'); }],
      untracked: [{}, repo => fs.writeFileSync(path.join(repo, 'new'), 'new')],
      stash: [{}, repo => { fs.writeFileSync(path.join(repo, 'file'), 'stashed'); git(repo, 'stash', '-q'); }],
      reflog: [{}, repo => { commit(repo, 'dropped'); git(repo, 'reset', '-q', '--hard', 'HEAD~1'); }],
      detached: [{}, repo => { git(repo, 'checkout', '-q', '--detach'); commit(repo, 'detached'); }],
      tag: [{}, repo => { commit(repo, 'tagged'); git(repo, 'tag', 'keep'); git(repo, 'reset', '-q', '--hard', 'HEAD~1'); fs.rmSync(path.join(repo, '.git/logs'), { recursive: true }); }],
      hidden: [{}, repo => { git(repo, 'update-index', '--assume-unchanged', 'file'); fs.writeFileSync(path.join(repo, 'file'), 'hidden edit'); }],
      'no-remote': [{ url: null, pushed: false }],
      'local-remote': [{ url: '/srv/mirror/dep.git' }], 'file-remote': [{ url: 'file:///srv/mirror/dep.git' }], 'loopback-remote': [{ url: 'ssh://git@localhost/dep.git' }],
      'never-fetched': [{ pushed: false }],
      inner: [{}, repo => { fs.mkdirSync(path.join(repo, 'inner')); git(path.join(repo, 'inner'), 'init', '-q'); }],
      'broken-head': [{}, repo => fs.writeFileSync(path.join(repo, '.git/refs/heads/main'), '1'.repeat(40) + '\n')],
      worktree: [{}, repo => git(repo, 'worktree', 'add', '-q', '--detach', path.join(path.dirname(repo), '../outside-' + count), 'HEAD')],
    };
    // One case per slot keeps the entry limit out of this matrix.
    for (const [name, [options, change]] of Object.entries(cases)) {
      const f = fixture(), repo = f.nest(name, options); change?.(repo);
      const files = () => fs.readdirSync(repo, { recursive: true }).sort(), before = files(), inode = fs.statSync(repo).ino;
      const row = f.ok().nested[name];
      assert.equal(row?.action, 'quarantined', `${name}: ${JSON.stringify(row)}`);
      assert.ok(!fs.existsSync(repo));
      assert.equal(path.dirname(row.quarantine), quarantineOf(f)); assert.match(path.basename(row.quarantine), /^\d{8}T\d{6}Z-[a-f0-9]{12}$/);
      const payload = path.join(row.quarantine, 'payload');
      assert.equal(fs.statSync(payload).ino, inode, 'moved, not copied');
      assert.deepEqual(fs.readdirSync(payload, { recursive: true }).sort(), before, name + ' is complete');
      const receipt = JSON.parse(fs.readFileSync(path.join(row.quarantine, 'source.json')));
      assert.equal(receipt.path, repo); assert.equal(receipt.previousOwner.runId, 'earlier-run'); assert.equal(receipt.reason, row.reason);
      assert.equal(fs.statSync(quarantineOf(f)).mode & 0o777, 0o700);
      f.ok(); assert.ok(fs.existsSync(payload), 'a later checkout leaves quarantine alone');
    }
    console.log(`PASS ${Object.keys(cases).length} kinds of possibly unique commits or edits move to a dated quarantine intact`);
  }
  {
    const f = fixture(), lender = f.nest('lender'), borrower = f.at('borrower');
    execFileSync('git', ['clone', '-q', '--shared', lender, borrower], { env });
    git(borrower, 'commit', '-q', '--allow-empty', '-m', 'unique');
    const { nested } = f.ok();
    assert.deepEqual([nested.lender.action, nested.borrower.action], ['quarantined', 'quarantined'], 'the objects of a borrower survive');
    // A linked checkout whose Git directory is elsewhere is moved; that directory is not touched.
    const outside = path.join(path.dirname(f.root), 'outside'); fs.mkdirSync(outside); git(outside, 'init', '-q');
    fs.writeFileSync(path.join(outside, 'a'), 'a'); git(outside, 'add', '.'); git(outside, 'commit', '-qm', 'a');
    git(outside, 'worktree', 'add', '-q', '--detach', f.at('linked'));
    assert.equal(f.ok().nested.linked.action, 'quarantined'); assert.ok(fs.existsSync(path.join(outside, '.git/worktrees/linked/HEAD')));
    console.log('PASS object lenders and linked checkouts are kept');
  }
  {
    const f = fixture();
    const kept = ['build/cache', '.data/run-1/clone'].map(name => f.nest(name, { url: null, pushed: false }));
    const { nested, code, stderr } = f.checkout();
    assert.equal(code, 0, stderr); assert.deepEqual(nested, {});
    for (const repo of kept) assert.ok(fs.existsSync(path.join(repo, 'file')), repo);
    console.log('PASS ignored build caches and .data are not touched');
  }
  {
    // A registered module keeps local commits and is never treated as residue, but a repository inside it is.
    const f = fixture(), module = path.join(path.dirname(f.root), 'module'); fs.mkdirSync(module); git(module, 'init', '-q');
    fs.writeFileSync(path.join(module, 'm'), 'm'); git(module, 'add', '.'); git(module, 'commit', '-qm', 'module');
    const source = path.join(path.dirname(f.root), 'source');
    git(source, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', module, 'engine'); git(source, 'commit', '-qam', 'module');
    git(f.repository, 'fetch', '-q', source, 'HEAD:refs/heads/next'); f.commit = git(source, 'rev-parse', 'HEAD'); f.ok();
    git(f.workspace, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
    const engine = f.at('engine'), gitdir = git(engine, 'rev-parse', '--absolute-git-dir');
    git(engine, 'commit', '-q', '--allow-empty', '-m', 'local'); const local = git(engine, 'rev-parse', 'HEAD');
    f.nest('engine/deps/inner');
    const { nested } = f.ok();
    assert.deepEqual(Object.entries(nested).map(([name, row]) => [name, row.action]), [['engine/deps/inner', 'removed']]);
    assert.equal(git(engine, 'rev-parse', '--absolute-git-dir'), gitdir); assert.equal(git(engine, 'cat-file', '-t', local), 'commit');
    assert.equal(git(engine, 'status', '--porcelain'), ''); assert.ok(!fs.existsSync(f.at('engine/deps')));
    console.log('PASS a registered submodule stays; a repository left inside it is cleaned');
  }
  {
    const f = fixture(), target = path.join(path.dirname(f.root), 'target'); fs.mkdirSync(target); git(target, 'init', '-q');
    for (let i = 10; i < 22; i++) { fs.mkdirSync(f.at('link-' + i)); fs.writeFileSync(f.at(`link-${i}/a`), 'a'); fs.symlinkSync(path.join(target, '.git'), f.at(`link-${i}/.git`)); }
    const refused = f.checkout();
    assert.notEqual(refused.code, 0);
    for (const row of Object.values(refused.nested)) assert.deepEqual([row.action, row.reason], ['left', 'symlink refused']);
    assert.equal(refused.dirty.total, 12); assert.equal(refused.dirty.paths.length, 10);
    assert.match(refused.stderr, /slot still dirty: .*devbox-cn-1; left: "link-10\/", .* and 2 more/); assert.doesNotMatch(refused.stderr, /link-20/);
    assert.ok(fs.existsSync(path.join(target, '.git/HEAD'))); assert.ok(fs.existsSync(f.at('link-10/a'))); assert.ok(!fs.existsSync(quarantineOf(f)));
    console.log('PASS symlinked Git directories are refused and at most 10 leftover paths are named');
  }
  {
    const f = fixture(), store = quarantineOf(f); fs.mkdirSync(store, { mode: 0o700 });
    const entry = (i, bytes) => { const dir = path.join(store, 'entry-' + i); fs.mkdirSync(path.join(dir, 'payload'), { recursive: true }); fs.writeFileSync(path.join(dir, 'source.json'), JSON.stringify({ bytes })); return dir; };
    for (let i = 0; i < 6; i++) entry('half-' + i, 1);
    assert.equal(f.checkout().quarantine, undefined, 'exactly half is not over half');
    entry('half-6', 1); assert.deepEqual(f.checkout().quarantine, { path: store, entries: 7, entryLimit: 12, bytes: 7, byteLimit: 40 * 1024 ** 3, overHalf: true });
    for (let i = 0; i < 7; i++) fs.rmSync(path.join(store, 'entry-half-' + i), { recursive: true });
    const entries = Array.from({ length: 12 }, (_, i) => entry(i, 1)), repo = f.nest('unique', { pushed: false });
    const full = f.checkout();
    assert.notEqual(full.code, 0); assert.match(full.nested.unique.reason, /quarantine full: 12 entries/); assert.deepEqual(full.dirty.paths, ['unique/']);
    assert.ok(fs.existsSync(path.join(repo, 'file'))); for (const dir of entries) assert.ok(fs.existsSync(dir), 'a full quarantine never evicts');
    for (const dir of entries) fs.rmSync(dir, { recursive: true });
    const large = entry('large', 40 * 1024 ** 3); assert.match(f.checkout().nested.unique.reason, /quarantine full: 1 entries/);
    fs.rmSync(large, { recursive: true });
    fs.chmodSync(store, 0o755); assert.equal(f.checkout().nested.unique.reason, 'unsafe quarantine directory'); fs.chmodSync(store, 0o700);
    // Repair cleans at the current commit and keeps the earlier job in the receipt.
    const meta = f.at('.devbox-run.json'), before = JSON.parse(fs.readFileSync(meta));
    assert.equal(f.ok({ repair: true, commit: undefined, job: undefined, holder: undefined, runId: undefined }).nested.unique.action, 'quarantined');
    const after = JSON.parse(fs.readFileSync(meta)); for (const key of ['job', 'runId', 'holder']) assert.equal(after[key], before[key]);
    fs.rmSync(f.workspace, { recursive: true }); assert.equal(f.checkout({ repair: true, commit: undefined }).code, 0); assert.ok(!fs.existsSync(f.workspace));
    console.log('PASS the quarantine is bounded without eviction and repair reuses the same cleaning');
  }
  {
    // Another repository's commit has other ignore rules, so output that the project ignores becomes untracked.
    const f = fixture(), source = path.join(path.dirname(f.root), 'source'), meta = f.at('.devbox-run.json');
    fs.writeFileSync(path.join(source, '.gitignore'), 'build/\n/.data/\napps/ui/.data/\nscenes/\n'); git(source, 'commit', '-qam', 'ignore output');
    git(f.repository, 'fetch', '-q', source, 'HEAD:refs/heads/project'); const project = f.commit = git(source, 'rev-parse', 'HEAD'); f.ok();
    const foreign = path.join(path.dirname(f.root), 'foreign'); fs.mkdirSync(foreign); git(foreign, 'init', '-q');
    fs.writeFileSync(path.join(foreign, 'other'), 'other'); git(foreign, 'add', '.'); git(foreign, 'commit', '-qm', 'foreign');
    git(f.repository, 'fetch', '-q', foreign, 'HEAD:refs/heads/foreign'); f.commit = git(foreign, 'rev-parse', 'HEAD');
    // The clone is fully pushed: outside .data it would be removed.
    const kept = ['apps/ui/.data/only-copy', 'scenes/doc/.data/run/result', '.data/run/top'], clone = f.nest('scenes/doc/.data/clone');
    for (const name of kept) { fs.mkdirSync(path.dirname(f.at(name)), { recursive: true }); fs.writeFileSync(f.at(name), name); }
    fs.writeFileSync(f.at('scenes/doc/plain'), 'leftover');
    const intact = () => { for (const name of kept) assert.equal(fs.readFileSync(f.at(name), 'utf8'), name); assert.ok(fs.existsSync(path.join(clone, 'file'))); };
    const switched = f.checkout(); assert.equal(switched.code, 0, switched.stderr); assert.deepEqual(switched.nested, {});
    intact(); assert.ok(!fs.existsSync(f.at('scenes/doc/plain')), 'other leftovers are still cleaned');
    // Something that cannot be cleaned beside a kept .data is still named.
    f.commit = project; f.ok(); f.commit = git(foreign, 'rev-parse', 'HEAD');
    fs.mkdirSync(f.at('apps/ui/stuck')); fs.writeFileSync(f.at('apps/ui/stuck/a'), 'a'); fs.symlinkSync(path.join(foreign, '.git'), f.at('apps/ui/stuck/.git'));
    const refused = f.checkout(); assert.notEqual(refused.code, 0); assert.match(refused.stderr, /slot still dirty: .*left: "apps\//); intact();
    assert.equal(git(f.workspace, 'rev-parse', 'HEAD'), f.commit, 'the failed switch left the foreign commit');
    fs.unlinkSync(f.at('apps/ui/stuck/.git'));
    const repair = { repair: true, commit: undefined, job: undefined, holder: undefined, runId: undefined };
    const repaired = () => { assert.equal(f.checkout(repair).code, 0); assert.equal(git(f.workspace, 'rev-parse', 'HEAD'), project); assert.equal(git(f.workspace, 'status', '--porcelain'), ''); intact(); };
    const receipt = JSON.parse(fs.readFileSync(meta)); assert.equal(receipt.commit, project); repaired();
    // A receipt written before commits were recorded: the reflog shows where HEAD was at that time.
    git(f.workspace, 'reset', '-q', '--hard', f.commit);
    const { commit, ...old } = receipt; fs.writeFileSync(meta, JSON.stringify({ ...old, lastUsed: Date.now() / 1000 - 60 }));
    const log = path.join(git(f.workspace, 'rev-parse', '--absolute-git-dir'), 'logs/HEAD'), moves = fs.readFileSync(log, 'utf8').trim().split('\n');
    fs.writeFileSync(log, moves.map((line, i) => i === moves.length - 1 ? line : line.replace(/> \d+ /, `> ${Math.floor(Date.now() / 1000) - 120} `)).join('\n') + '\n');
    repaired(); assert.equal(JSON.parse(fs.readFileSync(meta)).commit, project);
    console.log('PASS nested .data is kept and not dirty, and repair returns to the last prepared commit of the project');
  }
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
