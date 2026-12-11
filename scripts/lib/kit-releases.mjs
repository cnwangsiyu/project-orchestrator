import fs from 'node:fs';
import { releaseHasTurns } from './kit-turn-pins.mjs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, gitRun } from './landing-git.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';

const format = 'project-orchestrator-releases-v1';
const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const stat = p => fs.lstatSync(p, { throwIfNoEntry: false });
const json = p => JSON.parse(readRegularFile(p));
const write = (p, data) => replaceRegularFile(p, JSON.stringify(data) + '\n');
const identity = p => { const s = fs.lstatSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; };
const insist = (ok, message) => { if (!ok) throw Error(message); };
const rootOf = live => path.join(path.dirname(live), `.${path.basename(live)}-releases`);
const commonDir = i => i.submodule?.common ?? path.join(i.store, 'anchor/.git');
const admin = (i, ...args) => git(i.store, `--git-dir=${commonDir(i)}`, ...args);
const top = repo => git(repo, 'rev-parse', '--show-toplevel');
const head = repo => git(repo, 'rev-parse', 'HEAD');
const recordFile = (i, sha) => path.join(i.store, 'records', `${sha}.json`);
const tree = (i, sha) => { insist(oid.test(sha), 'expected a full commit ID'); return path.join(i.store, 'trees', sha); };
// Wall-clock adjustments must not make a running process look older than a
// reboot. An unavailable boot identity disables deletion, not installation.
const bootFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function bootId() {
  try {
    const id = process.platform === 'linux' ? fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8') :
      process.platform === 'darwin' ? spawnSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 2000 }).stdout : '';
    return bootFormat.test(id.trim()) ? id.trim().toLowerCase() : null;
  } catch { return null; }
}
function clean(repo, sha, ignored = false) {
  insist(head(repo) === sha && gitRun(repo, ['symbolic-ref', '-q', 'HEAD']).status === 1 &&
    !git(repo, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none', ...(ignored ? ['--ignored'] : [])),
  `expected a clean detached checkout of ${sha}: ${repo}`);
}

// A parent gitlink must remain a DIRECTORY. Exchanging two real directories of
// symlinks is one namespace operation; Git never sees a symlink at the gitlink.
// No two-rename fallback (which would leave hooks and _shared/res briefly absent).
function exchange(a, b) {
  const code = `import ctypes, os, sys
lib = ctypes.CDLL(None, use_errno=True)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin': rc = lib.renamex_np(a, b, 2)  # RENAME_SWAP
elif sys.platform.startswith('linux'): rc = lib.renameat2(-100, a, -100, b, 2)  # RENAME_EXCHANGE
else: sys.exit(2)
if rc: print(ctypes.get_errno(), file=sys.stderr); sys.exit(1)`;
  const r = spawnSync('python3', ['-B', '-c', code, a, b], { encoding: 'utf8' });
  const errno = /^\d+$/.test(r.stderr?.trim()) ? ` (errno ${r.stderr.trim()})` : '';
  insist(r.status === 0, `atomic directory exchange unavailable or failed${errno}; no non-atomic fallback`);
}

export function installation(live) {
  live = fs.realpathSync(live);
  const store = rootOf(live), file = path.join(store, 'installation.json');
  insist(stat(store)?.isDirectory() && stat(store).uid === process.getuid() && stat(file)?.isFile(), 'unmanaged kit; run kit-release.mjs migrate during one owner maintenance window');
  const i = json(file);
  insist(i.format === format && i.live === live && i.store === store && i.storeId === identity(store) && oid.test(i.original), 'release installation identity mismatch');
  for (const name of ['trees', 'records', 'views']) insist(stat(path.join(store, name))?.isDirectory(), `unexpected release store entry: ${name}`);
  return i;
}
function verified(i, sha) {
  const dir = tree(i, sha), record = recordFile(i, sha);
  insist(stat(dir)?.isDirectory() && stat(record)?.isFile() && json(record).id === identity(dir), 'release is not a recorded generated worktree');
  const anchor = commonDir(i);
  insist(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir') === anchor && top(dir) === dir, 'release Git metadata mismatch');
  clean(dir, sha, true);
  return dir;
}
function checkView(view, dir) {
  const actual = fs.readdirSync(view).sort(), names = fs.readdirSync(dir).sort();
  insist(stat(view)?.isDirectory() && actual.length === names.length && names.every((name, n) => actual[n] === name &&
    stat(path.join(view, name)).isSymbolicLink() && fs.readlinkSync(path.join(view, name)) === path.join(dir, name)), 'unexpected entries in release view; nothing removed');
}
export function currentRelease(i) {
  const link = path.join(i.live, '.git');
  insist(stat(link)?.isSymbolicLink(), 'not a managed live view; migration required');
  const dir = path.dirname(fs.readlinkSync(link)), sha = path.basename(dir);
  insist(dir === tree(i, sha), 'unrecognized live view');
  checkView(i.live, verified(i, sha));
  return sha;
}
function permissions(dir, readOnly) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) permissions(p, readOnly);
    else if (entry.isFile()) {
      insist(stat(p).nlink === 1, 'unexpected hard-linked release file');
      fs.chmodSync(p, (stat(p).mode & 0o111 ? 0o555 : 0o444) | (readOnly ? 0 : 0o200));
    } else insist(entry.isSymbolicLink(), 'unexpected release file type');
  }
  fs.chmodSync(dir, readOnly ? 0o555 : 0o755);
}
export function prepareRelease(i, source, sha) {
  const dir = tree(i, sha);
  if (stat(dir)) return verified(i, sha);
  insist(!stat(recordFile(i, sha)), 'release record exists without a worktree');
  admin(i, 'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', source, sha);
  admin(i, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--quiet', '--detach', dir, sha);
  git(dir, 'config', '--worktree', 'core.worktree', dir);
  clean(dir, sha, true);
  permissions(dir, true);
  write(recordFile(i, sha), { id: identity(dir), lastUse: Date.now(), boot: bootId() });
  return verified(i, sha);
}
function makeView(where, dir) {
  fs.mkdirSync(where, { mode: 0o755 });
  for (const name of fs.readdirSync(dir)) fs.symlinkSync(path.join(dir, name), path.join(where, name));
  checkView(where, dir);
  // Keep the view directory renameable: changing '..' in a cross-parent
  // exchange needs directory write permission on Linux. Its targets are read-only.
}
function removeView(view, target) {
  checkView(view, target);
  fs.chmodSync(view, 0o755);
  for (const name of fs.readdirSync(view)) fs.unlinkSync(path.join(view, name));
  fs.rmdirSync(view);
}
function touch(i, sha, extra = {}) {
  const file = recordFile(i, sha);
  write(file, { ...json(file), lastUse: Date.now(), boot: bootId(), ...extra });
}
export function activateRelease(i, previous, next) {
  insist(currentRelease(i) === previous, 'live changed before release activation');
  const dir = verified(i, next);
  if (previous === next) return;
  const stage = fs.mkdtempSync(path.join(i.store, 'views/switch-')), view = path.join(stage, 'view');
  makeView(view, dir);
  // A shell can have the public directory itself as cwd. Keep that directory
  // and its links intact after the exchange, not just the target worktree.
  // Record both possible outcomes before the syscall: even a candidate that
  // was visible only until a failed readback can have a process in its view.
  write(path.join(stage, 'receipt.json'), { store: i.storeId, stage: identity(stage),
    sides: [{ id: identity(i.live), sha: previous }, { id: identity(view), sha: next }] });
  touch(i, previous, { active: true });
  touch(i, next, { prior: previous });
  exchange(i.live, view);
  try { insist(currentRelease(i) === next && top(i.live) === dir, 'release readback failed'); }
  catch (error) { exchange(i.live, view); insist(currentRelease(i) === previous, 'rollback readback failed'); throw error; }
  touch(i, next, { active: true });
}

export function migrationPlan(live, { preview = false } = {}) {
  live = fs.realpathSync(live);
  insist(top(live) === live, 'migration needs the actual legacy checkout root');
  const original = head(live); clean(live, original);
  // Leave ordinary interpreter caches in the original, including on undo.
  // Do not silently hide other machine-only inputs behind a generated release.
  for (const file of git(live, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard').split('\0').filter(Boolean))
    insist(/^scripts\/(?:[^/]+\/)*__pycache__\/[^/]+\.pyc$/.test(file) && stat(path.join(live, file))?.isFile(), 'unexpected ignored legacy input; inspect before migration');
  const bootstrapRequired = !stat(path.join(live, 'scripts/lib/kit-releases.mjs'))?.isFile();
  insist(!bootstrapRequired || preview, 'bootstrap the release-aware kit first; old runners can reopen the public path');
  const parent = git(live, 'rev-parse', '--show-superproject-working-tree');
  if (parent) insist(git(parent, 'rev-parse', `HEAD:${path.relative(parent, live)}`) === original, 'parent pin does not match legacy checkout');
  const store = rootOf(live);
  insist(!stat(store), `release store already exists; inspect rather than overwriting: ${store}`);
  const dot = path.join(live, '.git'), common = git(live, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  let submodule = null;
  if (stat(dot).isFile()) {
    const core = git(live, 'config', '--local', '--get', 'core.worktree');
    insist(parent && common === git(live, 'rev-parse', '--absolute-git-dir') && path.resolve(common, core) === live, 'unsupported legacy gitfile; expected a primary absorbed submodule');
    const flag = gitRun(live, ['config', '--local', '--get', 'extensions.worktreeConfig']);
    insist(flag.status === 1 && !stat(path.join(common, 'config.worktree')) &&
      !(stat(path.join(common, 'worktrees')) && fs.readdirSync(path.join(common, 'worktrees')).some(n => stat(path.join(common, 'worktrees', n, 'config.worktree')))),
    'existing per-worktree configuration requires owner inspection');
    submodule = { common, core, gitfile: readRegularFile(dot).toString(), mode: stat(dot).mode & 0o777 };
    insist(/^gitdir: [^\r\n]+\n?$/.test(submodule.gitfile), 'unexpected legacy gitfile');
  } else insist(stat(dot).isDirectory() && !parent && git(live, 'worktree', 'list', '--porcelain').split(/^worktree /m).length === 2,
    'standalone migration requires a primary checkout without linked worktrees');
  return { format, live, store, original, originalId: identity(live), parent, submodule, bootstrapRequired };
}
export function migrate(live) {
  const i = migrationPlan(live), { store, original } = i;
  fs.mkdirSync(store, { mode: 0o700 });
  fs.writeFileSync(path.join(store, '.gitignore'), '*\n', { flag: 'wx' });
  i.storeId = identity(store);
  for (const n of ['trees', 'records', 'views']) fs.mkdirSync(path.join(store, n));
  if (i.submodule) {
    // Keep all existing branches, refs, object storage and worktree identities.
    // Git's documented worktreeConfig migration: core.worktree belongs only
    // to the primary checkout, never to sibling task worktrees.
    const cfg = path.join(i.submodule.common, 'config.worktree');
    git(live, 'config', '--file', cfg, 'core.worktree', i.submodule.core);
    try {
      git(live, 'config', '--local', '--unset', 'core.worktree');
      git(live, 'config', '--local', 'extensions.worktreeConfig', 'true');
    } catch (error) { restoreConfig(i); throw error; }
  } else {
    const anchor = path.join(store, 'anchor');
    git(store, 'clone', '--quiet', '--no-local', '--no-checkout', '--no-tags', live, anchor);
    git(anchor, 'remote', 'set-url', 'origin', git(live, 'remote', 'get-url', 'origin'));
    git(anchor, 'remote', 'set-url', '--push', 'origin', git(live, 'remote', 'get-url', '--push', 'origin'));
    for (const setting of ['user.name', 'user.email']) {
      const r = gitRun(live, ['config', '--get', setting]);
      if (r.status === 0) git(anchor, 'config', '--local', setting, r.stdout.trim());
    }
    git(anchor, 'config', 'extensions.worktreeConfig', 'true');
  }
  try {
    const dir = prepareRelease(i, live, original), backup = path.join(store, 'original');
    makeView(backup, dir);
    write(path.join(store, 'installation.json'), i);
    clean(live, original);
    exchange(live, backup);
    try {
      if (i.submodule) {
        // Keep existing task worktrees attached to their original common repo. Only
        // its primary checkout moved; its relative gitfile/config are saved for undo.
        legacyGitfile(i, backup, `gitdir: ${i.submodule.common}\n`);
        git(backup, 'config', '--worktree', 'core.worktree', backup);
        insist(top(backup) === backup && head(backup) === original, 'legacy backup Git readback failed');
      }
      insist(currentRelease(i) === original && top(live) === dir, 'migration readback failed');
    } catch (error) { restoreLegacyPointers(i, backup); exchange(live, backup); throw error; }
    touch(i, original, { active: true });
  } catch (error) {
    if (identity(live) === i.originalId) restoreConfig(i);
    throw error;
  }
  return i;
}
export function rollbackTarget(i, current, to) {
  insist(to === json(recordFile(i, current)).prior, 'rollback requires the immediate previous release');
  verified(i, to);
  insist(json(recordFile(i, to)).active, 'not a previously active release');
  return to;
}
function legacyGitfile(i, backup, data) {
  const file = path.join(backup, '.git'), actual = readRegularFile(file).toString();
  insist([i.submodule.gitfile, `gitdir: ${i.submodule.common}\n`].includes(actual), 'legacy gitfile changed; left untouched');
  replaceRegularFile(file, data);
  fs.chmodSync(file, i.submodule.mode);
}
function restoreLegacyPointers(i, backup) {
  if (!i.submodule) return;
  admin(i, 'config', '--file', path.join(i.submodule.common, 'config.worktree'), 'core.worktree', i.submodule.core);
  legacyGitfile(i, backup, i.submodule.gitfile);
}
function restoreConfig(i) {
  if (!i.submodule) return;
  admin(i, 'config', '--local', 'core.worktree', i.submodule.core);
  if (gitRun(i.store, [`--git-dir=${commonDir(i)}`, 'config', '--local', '--get', 'extensions.worktreeConfig']).status === 0)
    admin(i, 'config', '--local', '--unset', 'extensions.worktreeConfig');
  admin(i, 'config', '--file', path.join(commonDir(i), 'config.worktree'), '--unset', 'core.worktree');
  const cfg = path.join(commonDir(i), 'config.worktree');
  if (stat(cfg)?.size === 0) fs.unlinkSync(cfg);
}
export function undoPlan(i, expected) {
  insist(currentRelease(i) === expected, 'current SHA changed; undo refused');
  const backup = path.join(i.store, 'original');
  insist(identity(backup) === i.originalId, 'legacy backup identity mismatch');
  if (!i.submodule) { insist(top(backup) === backup, 'legacy Git root changed'); clean(backup, i.original); return backup; }
  const common = commonDir(i), cfg = path.join(common, 'config.worktree');
  const names = file => git(i.store, 'config', '--file', file, '--name-only', '--list');
  insist(names(cfg) === 'core.worktree' && [backup, i.submodule.core].includes(git(i.store, 'config', '--file', cfg, '--get', 'core.worktree')),
    'primary per-worktree config changed; leave it untouched');
  // Explicit pointers also cover a crash immediately after the migration's
  // exchange, before the original gitfile was relocated to the backup path.
  insist([i.submodule.gitfile, `gitdir: ${common}\n`].includes(readRegularFile(path.join(backup, '.git')).toString()) &&
    admin(i, 'rev-parse', 'HEAD') === i.original && gitRun(i.store, [`--git-dir=${common}`, 'symbolic-ref', '-q', 'HEAD']).status === 1 &&
    !admin(i, `--work-tree=${backup}`, 'status', '--porcelain', '--untracked-files=all'), 'original checkout changed; undo refused');
  const generated = new Set(fs.readdirSync(path.join(i.store, 'records')).map(n => tree(i, n.replace(/\.json$/, ''))));
  for (const id of fs.readdirSync(path.join(common, 'worktrees'))) {
    const config = path.join(common, 'worktrees', id, 'config.worktree');
    if (!stat(config)) continue;
    const wt = git(i.store, 'config', '--file', config, '--get', 'core.worktree');
    insist(names(config) === 'core.worktree' && generated.has(wt) && git(wt, 'rev-parse', '--absolute-git-dir') === path.dirname(config),
      'a task acquired independent per-worktree config; leave it untouched');
  }
  return backup;
}
export function undo(i, expected) {
  const backup = undoPlan(i, expected);
  restoreLegacyPointers(i, backup);
  try { exchange(i.live, backup); } catch (error) {
    if (i.submodule) {
      legacyGitfile(i, backup, `gitdir: ${i.submodule.common}\n`);
      git(backup, 'config', '--worktree', 'core.worktree', backup);
    }
    throw error;
  }
  restoreConfig(i);
  insist(identity(i.live) === i.originalId && top(i.live) === i.live && head(i.live) === i.original, 'undo readback failed');
}

// Offline collector only. A JS process need not keep its source file open:
// age alone, PID files alone, and lsof alone are each insufficient evidence.
export function collect(i, hours = 48, dryRun = true) {
  insist(Number.isSafeInteger(hours) && hours >= 1, 'retention must be a positive integer number of hours');
  const live = currentRelease(i), now = Date.now(), boot = bootId();
  const previous = json(recordFile(i, live)).prior, results = [];
  for (const name of fs.readdirSync(path.join(i.store, 'records'))) {
    const sha = name.replace(/\.json$/, '');
    if (!oid.test(sha) || name !== sha + '.json' || sha === live || sha === previous || sha === i.original) continue;
    const record = json(recordFile(i, sha));
    if (releaseHasTurns(i.store, sha)) { results.push(`retain (running or unconfirmed turns) ${sha}`); continue; }
    if (!Number.isSafeInteger(record.lastUse) || now - record.lastUse < hours * 3600000 || !boot || !bootFormat.test(record.boot) || record.boot.toLowerCase() === boot) continue;
    const dir = verified(i, sha);
    const views = [];
    for (const name of fs.readdirSync(path.join(i.store, 'views'))) {
      insist(/^switch-[A-Za-z0-9]+$/.test(name), 'unexpected release staging directory');
      const stage = path.join(i.store, 'views', name), view = path.join(stage, 'view');
      insist(stat(stage)?.isDirectory() && fs.readdirSync(stage).sort().join(',') === 'receipt.json,view', 'unexpected retired view contents');
      const receipt = json(path.join(stage, 'receipt.json'));
      const side = receipt.sides.find(s => s.id === identity(view));
      insist(receipt.store === i.storeId && receipt.stage === identity(stage) && side && oid.test(side.sha), 'retired view identity changed');
      if (side.sha === sha) { checkView(view, dir); views.push(view); }
    }
    const busy = [dir, ...views].some(p => {
      const open = spawnSync('lsof', ['-nP', '-Fp', '+D', p], { encoding: 'utf8', timeout: 30000 });
      const users = spawnSync('pgrep', ['-f', p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')], { encoding: 'utf8', timeout: 10000 });
      return [open, users].some(r => r.error || r.status !== 1 || r.stderr || r.stdout);
    });
    if (busy) { results.push(`retain (busy or unknown) ${sha}`); continue; }
    if (!dryRun) {
      for (const view of views) {
        removeView(view, dir); fs.unlinkSync(path.join(path.dirname(view), 'receipt.json')); fs.rmdirSync(path.dirname(view));
      }
      permissions(dir, false);
      try { admin(i, 'worktree', 'remove', dir); }
      catch (error) { if (stat(dir)) permissions(dir, true); throw error; }
      fs.unlinkSync(recordFile(i, sha));
    }
    results.push(`${dryRun ? 'would collect' : 'collected'} ${sha}`);
  }
  return results;
}
