import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { installation, prepareRelease, activateRelease, currentRelease, collect } from '../lib/kit-releases.mjs';
import { readLiveHubCode } from '../lib/hub-revision.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kit-release-')));
const seed = path.join(home, 'seed'), live = path.join(home, '.agents/skills/project-orchestrator');
const shared = path.join(home, '.claude/orchestrator/_shared'), store = path.join(path.dirname(live), '.project-orchestrator-releases');
const env = { ...process.env, HOME: home, RULES_SHARED: shared, RES_DIR: shared, RES_COMMAND: path.join(shared, 'res'), GIT_CONFIG_NOSYSTEM: '1' };
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const cli = (...args) => spawnSync(process.execPath, [path.join(scripts, 'kit-release.mjs'), ...args], { env, encoding: 'utf8' });
const passes = (...args) => { const r = cli(...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
async function probeMessage(probe, expected) {
  const exited = (code, signal) => assert.fail(`release probe exited before ${expected} (${signal ?? `exit ${code}`})`);
  if (probe.exitCode !== null || probe.signalCode !== null) exited(probe.exitCode, probe.signalCode);
  const wait = new AbortController();
  try {
    return await Promise.race([
      once(probe, 'message', { signal: wait.signal }).then(([message]) => message),
      once(probe, 'exit', { signal: wait.signal }).then(([code, signal]) => exited(code, signal)),
    ]);
  } finally { wait.abort(); }
}
let child;
try {
  fs.mkdirSync(path.join(seed, 'scripts/res'), { recursive: true });
  fs.mkdirSync(shared, { recursive: true });
  fs.symlinkSync(path.join(live, 'scripts/res/res'), path.join(shared, 'res'));
  g(seed, 'init', '-b', 'main');
  fs.cpSync(path.join(scripts, 'lib'), path.join(seed, 'scripts/lib'), { recursive: true });
  fs.mkdirSync(path.join(seed, 'scripts/board'), { recursive: true });
  fs.copyFileSync(path.join(scripts, 'board/projects.json'), path.join(seed, 'scripts/board/projects.json'));
  for (const file of ['simulator-costs.json','sim_boot_cost.py','sim_devices.py','devbox_disk.py']) fs.copyFileSync(path.join(scripts,'res',file),path.join(seed,'scripts/res',file));
  for (const file of ['devbox-run.mjs', 'mini2-run.mjs', 'skill-autoupdate.mjs', 'render-hub-launchd.mjs', 'install-session-health-launchd.mjs']) fs.copyFileSync(path.join(scripts, file), path.join(seed, 'scripts', file));
  fs.writeFileSync(path.join(seed, 'scripts/probe.mjs'), `import { execFileSync } from 'node:child_process';
import { runnerRes } from './devbox-run.mjs'; import { remoteSource } from './mini2-run.mjs';
const probe = () => [execFileSync(runnerRes(), {encoding:'utf8'}).trim(), remoteSource().split('\\n').find(line=>/^# [ABC]$/.test(line))];
if (process.send) {process.send('ready'); process.once('message', () => {process.send([...probe(),execFileSync('./scripts/res/res',{encoding:'utf8'}).trim()]);process.disconnect()})}
else console.log(JSON.stringify(probe()));`);
  fs.cpSync(path.join(scripts, '../templates/launchd'), path.join(seed, 'templates/launchd'), { recursive: true });
  const commit = name => {
    fs.writeFileSync(path.join(seed, 'scripts/res/res'), `#!/bin/sh\nprintf '%s\\n' '${name}'\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(seed, 'scripts/res/dynamic_capacity.py'), `# ${name}\n`);
    fs.writeFileSync(path.join(seed, name), name);
    g(seed, 'add', '.'); g(seed, 'commit', '-qm', name); return g(seed, 'rev-parse', 'HEAD');
  };
  fs.writeFileSync(path.join(seed, '.gitignore'), '__pycache__/\n');
  const a = commit('A');
  fs.mkdirSync(path.dirname(live), { recursive: true }); g(home, 'clone', '--quiet', seed, live); g(live, 'checkout', '--detach', a);
  const b = commit('B'), c = commit('C');
  const cache = 'scripts/res/__pycache__/fixture.pyc';
  fs.mkdirSync(path.dirname(path.join(live, cache))); fs.writeFileSync(path.join(live, cache), 'original');
  const resLink = fs.lstatSync(path.join(shared, 'res')).ino;
  assert.match(passes('migrate', '--dry-run'), /would migrate/);
  assert.equal(fs.existsSync(store), false);
  assert.notEqual(cli('migrate').status, 0); assert.equal(fs.existsSync(store), false);
  passes('migrate', '--quiesced');
  const i = installation(live), original = path.join(store, 'trees', a);
  assert.equal(currentRelease(i), a);
  assert.equal(fs.statSync(path.join(original, 'scripts')).mode & 0o222, 0);
  child = fork(path.join(live, 'scripts/probe.mjs'), [], { cwd: live, env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  assert.equal(await probeMessage(child, 'ready'), 'ready');
  assert.match(cli('undo', '--expect', a, '--quiesced').stderr, /still active/);
  prepareRelease(i, seed, b); activateRelease(i, a, b);
  assert.equal(fs.lstatSync(path.join(shared, 'res')).ino, resLink);
  assert.equal(readLiveHubCode(live).revision, b); assert.equal(readLiveHubCode(original).revision, a);
  assert.equal(g(live, 'rev-parse', 'HEAD'), b);
  assert.equal(execFileSync(path.join(shared, 'res'), { encoding: 'utf8' }).trim(), 'B');
  const fresh = execFileSync(process.execPath, [path.join(live, 'scripts/probe.mjs')], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(fresh), ['B', '# B']);
  const reply = probeMessage(child, 'its reply'), exit = once(child, 'exit'); child.send('go');
  assert.deepEqual(await reply, ['A', '# A', 'A']); assert.deepEqual(await exit, [0, null]); child = null;
  const stage = path.join(home, 'staged-agents');
  execFileSync(process.execPath, [path.join(live, 'scripts/render-hub-launchd.mjs'), '--out', stage, '--accounts', 'main'], { env });
  const group = execFileSync(process.execPath, [path.join(live, 'scripts/install-session-health-launchd.mjs'), '--stage', stage], { env, encoding: 'utf8' });
  assert.ok(group.includes(live) && !group.includes(store));
  for (const name of fs.readdirSync(stage)) {
    const plist = fs.readFileSync(path.join(stage, name), 'utf8');
    assert.ok(plist.includes(live + '/scripts/') && !plist.includes(store), 'new service uses the stable entry');
  }
  const updates = execFileSync(process.execPath, [path.join(live, 'scripts/skill-autoupdate.mjs'), '--run'], { env, encoding: 'utf8' });
  assert.match(updates, /versioned landing owns checkout/); assert.equal(currentRelease(i), b);
  assert.match(passes('rollback', '--expect', b, '--to', a, '--dry-run'), /would rollback/);
  assert.notEqual(cli('rollback', '--expect', a, '--to', a).status, 0);
  passes('rollback', '--expect', b, '--to', a); assert.equal(currentRelease(i), a);
  assert.equal(fs.existsSync(path.join(live, 'B')), false, 'complete top-level namespace rolled back');
  const unused = prepareRelease(i, seed, c), record = path.join(store, 'records', c + '.json');
  assert.deepEqual(collect(i, 1), [], 'a new release is ineligible');
  assert.notEqual(cli('rollback', '--expect', a, '--to', c).status, 0, 'a staged candidate is not a rollback target');
  // If post-exchange readback fails, roll back immediately. A process could
  // still have entered the briefly visible C directory; its parked cwd pins C.
  const list = fs.readdirSync;
  try {
    fs.readdirSync = (p, ...args) => {
      if (p === live && fs.readlinkSync(path.join(live, '.git')) === path.join(unused, '.git')) throw Error('fixture: failed readback');
      return list(p, ...args);
    };
    assert.throws(() => activateRelease(i, a, c), /failed readback/);
  } finally { fs.readdirSync = list; }
  assert.equal(currentRelease(i), a);
  const old = JSON.parse(fs.readFileSync(record));
  fs.writeFileSync(record, JSON.stringify({ ...old, lastUse: 1 }));
  assert.deepEqual(collect(i, 1), [], 'same boot retains a release even when wall-clock age is large');
  const retired = { ...old, lastUse: 1, boot: '00000000-0000-0000-0000-000000000000' };
  fs.writeFileSync(record, JSON.stringify(retired));
  // Deterministic evidence for missing / busy / positively idle tools. GC never signals PIDs.
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin); const savedPath = process.env.PATH;
  const fake = (name, body) => fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  try {
    process.env.PATH = bin + ':' + savedPath; fake('pgrep', 'exit 1'); fake('lsof', 'exit 2');
    assert.match(collect(i, 1, false).join(), /retain/); assert.ok(fs.existsSync(unused));
    fake('lsof', 'printf "p123\\n"'); assert.match(collect(i, 1, false).join(), /retain/);
    fake('lsof', 'case "$4" in */views/*) printf "p321\\n";; *) exit 1;; esac');
    assert.match(collect(i, 1, false).join(), /retain/); assert.ok(fs.existsSync(unused));
    fake('lsof', 'exit 1'); assert.match(collect(i, 1).join(), /would collect/); assert.ok(fs.existsSync(unused));
    fs.writeFileSync(record, JSON.stringify({ ...retired, id: 'foreign' }));
    assert.throws(() => collect(i, 1, false), /not a recorded generated/);
    fs.writeFileSync(record, JSON.stringify(retired));
    assert.match(collect(i, 1, false).join(), /collected/); assert.equal(fs.existsSync(unused), false);
  } finally { process.env.PATH = savedPath; }
  assert.ok(fs.existsSync(path.join(store, 'trees', b)), 'previous release retained');
  passes('undo', '--expect', a, '--dry-run'); assert.equal(currentRelease(i), a);
  passes('undo', '--expect', a, '--quiesced'); assert.equal(g(live, 'rev-parse', '--show-toplevel'), live);
  assert.equal(fs.readFileSync(path.join(live, cache), 'utf8'), 'original');
  assert.equal(g(live, 'status', '--porcelain'), ''); assert.equal(g(live, 'rev-parse', 'HEAD'), a);
  console.log('PASS versioned release: late runner helpers, atomic activation and rollback, managed updater, GC guards, dry-run and exact undo');
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  const writable = dir => { fs.chmodSync(dir, 0o700); for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) writable(path.join(dir, e.name)); };
  writable(home); fs.rmSync(home, { recursive: true, force: true });
}
