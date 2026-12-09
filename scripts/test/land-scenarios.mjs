import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { migrate, currentRelease, installation, undoPlan, undo } from '../lib/kit-releases.mjs';
import { land } from '../land.mjs';
import { devboxSuitePlan } from '../lib/suite-placement.mjs';
import { landingHoldFile } from '../skill-autoupdate.mjs';

assert.deepEqual(devboxSuitePlan(42, cores => cores <= 6 ? 2 : 0), { shards: 1, parallel: 6 });
assert.deepEqual(devboxSuitePlan(42, cores => cores <= 3 ? 2 : cores <= 4 ? 1 : 0), { shards: 2, parallel: 3 });
assert.deepEqual(devboxSuitePlan(42, cores => cores <= 2 ? 1 : 0), { shards: 1, parallel: 2 });
assert.deepEqual(devboxSuitePlan(3, () => null), { shards: 1, parallel: 3 });

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'land-fixtures-')));
const initial = Array.from({length: 20}, (_, i) => `line ${i}`).join('\n') + '\n';
const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const log = (base, file) => fs.existsSync(path.join(base, file)) ? fs.readFileSync(path.join(base, file), 'utf8') : '';
function fixture(name, behavior = '', location = 'task.txt') {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  const remote = path.join(dir, 'bare.git'), live = path.join(dir, 'live'), shared = path.join(dir, 'shared');
  const task = path.join(dir, name), w = path.join(task, 'worktree'), advance = path.join(dir, 'advance');
  g(dir, 'init', '--bare', '--initial-branch=main', remote);
  g(dir, 'clone', remote, live);
  const write = (cwd, file, text, mode) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text, { mode });
  };
  const commit = (cwd, message) => {
    g(cwd, 'config', 'user.name', 'fixture'); g(cwd, 'config', 'user.email', 'fixture@example.invalid');
    g(cwd, 'add', '.'); g(cwd, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
    return g(cwd, 'rev-parse', 'HEAD');
  };
  write(live, 'task.txt', initial);
  write(live, 'scripts/lib/kit-releases.mjs', '// fixture deployment protocol\n');
  write(live, 'scripts/res/test/.keep', '');
  write(live, 'scripts/test/pipeline-invariants.mjs', '');
  write(live, 'scripts/res/res', '#!/bin/sh\nprintf "ok %s\\n" "$1"\n', 0o755);
  write(live, 'scripts/board.mjs', `import fs from 'node:fs'; fs.appendFileSync(process.env.LAND_FIXTURE_ROOT+'/board-log',process.argv.slice(2).join(' ')+'\\n');`);
  write(live, 'scripts/test/run-all.mjs', `import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const args=process.argv.slice(2), base=process.env.LAND_FIXTURE_ROOT;
if (args.includes('--help')) { console.log('usage: run-all'); process.exit(0); }
if (process.env.KIT_LAND || !args.includes('--no-local-retry') || args[args.indexOf('--on')+1] !== 'devbox' || !args.includes('--shards') || !args.includes('--parallel')) process.exit(4);
const marker=base+'/gate-log', first=!fs.existsSync(marker);
fs.appendFileSync(marker, 'gate\\n');
const behavior=fs.readFileSync(base+'/behavior','utf8');
if (behavior==='fail') process.exit(2);
if (behavior==='move' && first) execFileSync('git',['-C',base+'/advance','push','origin','HEAD:refs/heads/main']);
const names=args[args.indexOf('--files')+1].split(',');
fs.writeFileSync(args[args.indexOf('--report')+1], JSON.stringify({results:names.map(file=>({file,pass:true,place:behavior==='local'?'local':'devbox'}))}));
`);
  const previous = commit(live, 'baseline');
  g(live, 'push', 'origin', 'HEAD:refs/heads/main');
  g(live, 'checkout', '--detach', previous);
  fs.mkdirSync(task);
  g(dir, 'clone', remote, w);
  write(w, location, location === 'task.txt' ? initial.replace('line 0', 'changed 0') : '#!/usr/bin/env node\nthrow new ReferenceError("fixture smoke crash");\n');
  const sha = commit(w, 'fixture change');
  fs.writeFileSync(path.join(dir, 'behavior'), behavior);
  g(dir, 'clone', remote, advance);
  const move = (mode) => {
    if (mode === 'separate') write(advance, 'other.txt', 'upstream\n');
    else write(advance, 'task.txt', mode === 'overlap' ? initial.replace('line 18', 'changed 18') : initial.replace('line 0', 'conflict'));
    return commit(advance, 'upstream');
  };
  const remoteHead = () => g(remote, 'rev-parse', 'refs/heads/main');
  const invoke = async (opts = {}, overrides = {}) => {
    process.env.LAND_FIXTURE_ROOT = dir;
    const lines = [], original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
      const installed = overrides.live || live;
      if (!opts['dry-run'] && !opts['no-switch'] && !fs.lstatSync(path.join(installed, '.git')).isSymbolicLink()) migrate(installed);
      const published = await land({ task, commit: sha.slice(0, 8), suites: 'pipeline-invariants.mjs', ...opts }, { live, shared, refresh: () => {}, ...overrides });
      return { published, lines: lines.join('\n') };
    } catch (error) { return { error, lines: lines.join('\n') }; }
    finally { console.log = original; delete process.env.LAND_FIXTURE_ROOT; }
  };
  return { dir, task, shared, live, previous, sha, advance, remoteHead, move, invoke };
}

try {
  const normal = fixture('R-short-sha');
  const plan = await normal.invoke({'dry-run':true});
  assert.match(plan.lines, /GATE PLAN/);
  assert.equal(fs.existsSync(normal.shared), false);
  const receiveHook = path.join(normal.dir, 'bare.git', 'hooks', 'pre-receive');
  fs.writeFileSync(receiveHook, '#!/bin/sh\n[ "$KIT_LAND" = 1 ] || exit 1\nprintf "marked\\n" > kit-land-receipt\n', { mode: 0o755 });
  const done = await normal.invoke();
  assert.equal(done.error, undefined, done.lines);
  assert.match(done.lines, new RegExp(`RESOLVE OK ${normal.sha}`));
  assert.match(done.lines, /--shards 1 --parallel 1/);
  assert.equal(normal.remoteHead(), normal.sha);
  assert.equal(log(path.join(normal.dir, 'bare.git'), 'kit-land-receipt'), 'marked\n');
  assert.equal(g(normal.live, 'rev-parse', 'HEAD'), normal.sha);
  assert.match(log(normal.shared, 'rules-owner-ledger.md'), /landed [a-f0-9]+ \(R-short-sha\).*live smoke passed/);
  assert.match(log(normal.dir, 'board-log'), new RegExp(`set R-short-sha --project orchestrator --state done --note Landed ${normal.sha}`));
  assert.match(done.lines, /SMOKE OK scripts\/res\/res place-devboxes/);
  assert.match(done.lines, /HUBS SKIP not reloaded/);

  const managed = fixture('R-managed');
  const parentRemote = path.join(managed.dir, 'skills.git'), parent = path.join(managed.dir, 'skills');
  g(managed.dir, 'init', '--bare', '--initial-branch=main', parentRemote);
  g(managed.dir, 'clone', parentRemote, parent);
  g(parent, 'config', 'user.name', 'fixture');
  g(parent, 'config', 'user.email', 'fixture@example.invalid');
  g(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', path.join(managed.dir, 'bare.git'), 'project-orchestrator');
  g(parent, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial skills pin');
  g(parent, 'push', 'origin', 'main');
  const installed = path.join(parent, 'project-orchestrator');
  g(installed, 'checkout', '--detach', managed.previous);
  const originalGitfile = log(installed, '.git'), originalCore = g(installed, 'config', 'core.worktree');
  const sibling = path.join(managed.dir, 'existing-task');
  g(installed, 'worktree', 'add', '--detach', sibling, managed.previous);
  const managedDone = await managed.invoke({}, { live: installed });
  assert.equal(managedDone.error, undefined, managedDone.lines);
  assert.match(managedDone.lines, /SKILLS_PIN OK/);
  assert.equal(g(parent, 'rev-parse', 'HEAD'), g(parentRemote, 'rev-parse', 'refs/heads/main'));
  assert.equal(g(parent, 'rev-parse', 'HEAD:project-orchestrator'), managed.sha);

  assert.equal(g(parent, 'status', '--porcelain'), '');
  assert.equal(g(installed, 'rev-parse', '--path-format=absolute', '--git-common-dir'), g(sibling, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  assert.ok(g(installed, 'worktree', 'list', '--porcelain').includes('worktree ' + sibling));
  assert.equal(g(sibling, 'rev-parse', '--show-toplevel'), sibling);
  assert.equal(g(sibling, 'rev-parse', 'HEAD'), managed.previous);
  const managedInstall = installation(installed);
  assert.equal(currentRelease(managedInstall), managed.sha);
  g(sibling, 'config', '--worktree', 'fixture.preserve', 'yes');
  assert.throws(() => undoPlan(managedInstall, managed.sha), /worktree config|git config failed/);
  assert.equal(g(sibling, 'config', '--worktree', 'fixture.preserve'), 'yes');
  g(sibling, 'config', '--worktree', '--unset', 'fixture.preserve');
  fs.unlinkSync(g(sibling, 'rev-parse', '--path-format=absolute', '--git-path', 'config.worktree'));
  undo(managedInstall, managed.sha);
  assert.equal(log(installed, '.git'), originalGitfile);
  assert.equal(g(installed, 'config', 'core.worktree'), originalCore);
  assert.equal(g(installed, 'rev-parse', '--show-toplevel'), installed);
  assert.equal(g(installed, 'rev-parse', 'HEAD'), managed.previous);

  const conflict = fixture('R-conflict');
  const conflicting = conflict.move('conflict');
  g(conflict.advance, 'push', 'origin', 'HEAD:refs/heads/main');
  const rejected = await conflict.invoke();
  assert.match(rejected.lines, /INTEGRATE FAIL CONFLICT task.txt/);
  assert.equal(conflict.remoteHead(), conflicting);
  assert.equal(log(conflict.dir, 'gate-log'), '');

  for (const behavior of ['fail', 'local']) {
    const failing = fixture(`R-${behavior}`, behavior);
    const bad = await failing.invoke();
    assert.match(bad.lines, /GATE FAIL/);
    assert.equal(failing.remoteHead(), failing.previous);
    assert.equal(log(failing.dir, 'board-log'), '');
  }
  for (const mode of ['separate', 'overlap']) {
    const moving = fixture(`R-${mode}`, 'move');
    const newBase = moving.move(mode);
    const done = await moving.invoke({ 'no-switch': true });
    assert.equal(done.error, undefined, done.lines);
    assert.match(done.lines, mode === 'overlap' ? /overlap: task.txt/ : /no overlap; reusing suite receipts/);
    assert.equal(log(moving.dir, 'gate-log').match(/gate/g).length, mode === 'overlap' ? 2 : 1);
    assert.equal(moving.remoteHead(), done.published);
    assert.equal(g(moving.advance, 'show', '-s', '--format=%P', newBase), moving.previous);
    assert.equal(g(moving.live, 'rev-parse', 'HEAD'), moving.previous);
  }
  const broken = fixture('R-smoke', '', 'scripts/crash.mjs');
  const failure = await broken.invoke();
  assert.match(failure.lines, /SMOKE FAIL smoke failed: scripts\/crash.mjs --help/);
  assert.match(failure.lines, /ROLLBACK OK live unchanged.*candidate never exposed/);
  assert.match(failure.lines, /ORIGIN_MAIN PUBLISHED/);
  assert.equal(broken.remoteHead(), broken.sha);
  assert.equal(g(broken.live, 'rev-parse', 'HEAD'), broken.previous);
  assert.equal(JSON.parse(fs.readFileSync(landingHoldFile(broken.shared, broken.live))).revision, broken.sha);
  assert.equal(log(broken.dir, 'board-log'), '');
  const manual = spawnSync(path.join(normal.shared, 'kit-landings', fs.readdirSync(path.join(normal.shared, 'kit-landings'))[0], 'hooks/pre-push'), ['origin'], {
    input: 'HEAD abc refs/heads/main def\n', env: { ...process.env, KIT_LAND: '' }, stdio: ['pipe', 'ignore', 'pipe'], encoding: 'utf8',
  });
  assert.equal(manual.status, 0);
  assert.match(manual.stderr, /WARN: use scripts\/land\.mjs/);
  console.log('PASS land: dry-run, short SHA, conflict, suite/receipt failure, both kinds of main movement and live rollback');
} finally {
  // Generated release directories are intentionally read-only.
  const writable = dir => { fs.chmodSync(dir, 0o700); for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) writable(path.join(dir, e.name)); };
  writable(root); fs.rmSync(root, { recursive: true, force: true });
}
