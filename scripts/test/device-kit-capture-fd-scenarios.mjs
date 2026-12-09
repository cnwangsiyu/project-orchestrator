import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const lockHelper = fileURLToPath(new URL('../res/device-lock.py', import.meta.url));
const metadataCheck = spawnSync('python3', ['-B', '-c', `
import ast, os, sys
tree = ast.parse(open(sys.argv[1]).read())
functions = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef)
                            and node.name in ('alive', 'clean')], type_ignores=[])
exec(compile(functions, sys.argv[1], 'exec'))
def foreign_pid(pid, signal):
    raise PermissionError('fixture foreign PID')
os.kill = foreign_pid
assert alive(123)
row = {'pid': 123, 'id': 'fixture', 'action': 'a' * 120, 'mode': 'shared', 'startedAt': 'fixture'}
assert clean([row]) == [row]
assert clean([{**row, 'action': 'a' * 121}]) == []
`, lockHelper], { encoding: 'utf8' });
assert.equal(metadataCheck.status, 0, metadataCheck.stderr);

await withDeviceFixture(async ({ res, dir, bin, env, context, setupAndroidAccount, update, lease, short, apk, digest }) => {
  const { androidApproved, androidAccount, androidInstallCard } = setupAndroidAccount();
  const lockFile = path.join(dir, 'locks/.device-kit-endpoint-s21.lock');
  const daemonFile = path.join(dir, 'daemons.jsonl');
  const traceFile = path.join(dir, 'adb-starts.jsonl');
  const nativeDir = path.join(bin, 'native');
  fs.mkdirSync(nativeDir);
  fs.symlinkSync(path.join(bin, 'fixture'), path.join(nativeDir, 'adb'));
  fs.unlinkSync(path.join(bin, 'adb'));
  // Python forks directly, preserving any inherited descriptors even after
  // setsid. Exercise both explicit startup and an auto-restart during capture.
  fs.writeFileSync(path.join(bin, 'adb'), `#!/usr/bin/env python3
import fcntl, json, os, sys, time
from pathlib import Path
root = Path(${JSON.stringify(dir)})
endpoint = root / 'locks/.device-kit-endpoint-s21.lock'
locks = [endpoint, Path(str(endpoint) + '.active')]
def inherited():
    pins = []
    for file in locks:
        if not file.exists():
            continue
        target = file.stat()
        for fd in range(3, 64):
            try:
                actual = os.fstat(fd)
                if (actual.st_dev, actual.st_ino) == (target.st_dev, target.st_ino):
                    pins.append(file.name)
            except OSError:
                pass
    return pins
def free():
    if not endpoint.exists():
        return True
    with endpoint.open('r+') as file:
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False
def daemon(kind):
    if os.fork():
        return
    os.setsid()
    for fd in range(3):
        os.dup2(os.open(os.devnull, os.O_RDWR), fd)
    record = {'pid': os.getpid(), 'session': os.getsid(0), 'kind': kind, 'pins': inherited()}
    with (root / 'daemons.jsonl').open('a') as file:
        file.write(json.dumps(record) + '\\n')
    deadline = time.monotonic() + 60
    while not (root / 'stop-daemons').exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    (root / ('stopped-' + str(os.getpid()))).touch()
    os._exit(0)
args = sys.argv[1:]
if args == ['start-server']:
    with (root / 'adb-starts.jsonl').open('a') as file:
        file.write(json.dumps({'free': free(), 'pins': inherited()}) + '\\n')
    if (root / 'fail-start').exists():
        sys.exit(1)
    daemon('startup')
    sys.exit(0)
if any('logcat' in arg for arg in args) or 'install' in args:
    daemon('auto-restart')
os.execv(${JSON.stringify(path.join(nativeDir, 'adb'))}, [${JSON.stringify(path.join(nativeDir, 'adb'))}, *args])
`, { mode: 0o700 });

  const records = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const waitFor = async (predicate, running) => {
    const deadline = Date.now() + (running ? 30_000 : 10_000);
    let finished;
    running?.then(result => { finished = result; }, error => { finished = { stderr: error.message }; });
    while (!predicate()) {
      assert.ok(!finished, finished?.stderr || finished?.stdout || 'fixture capture exited before starting');
      assert.ok(Date.now() < deadline, 'fixture marker did not appear');
      await delay(50);
    }
  };
  const children = new Set();
  const terminated = new Set();
  const command = (verb, ...args) => {
    const child = spawn(res, ['device', verb, 's21', ...context, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    const done = new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; });
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('error', reject);
      child.on('close', status => { children.delete(child); resolve({ status, stdout, stderr }); });
    });
    child.done = done;
    return done;
  };
  const pass = got => { assert.equal(got.status, 0, got.stderr); return JSON.parse(got.stdout); };
  const assertFree = async () => {
    // Owner death is noticed by the supervisor's 250 ms watcher. Wait only
    // for that bounded cleanup, while the escaped daemons remain alive.
    const deadline = Date.now() + 3000;
    for (;;) {
      const result = spawnSync('python3', ['-B', '-c', `
import fcntl, sys
for name in sys.argv[1:]:
    with open(name, 'a+') as file:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
`, lockFile, lockFile + '.active'], { encoding: 'utf8' });
      if (result.status === 0) return;
      assert.ok(Date.now() < deadline, 'daemon pinned a transport lock: ' + result.stderr);
      await delay(50);
    }
  };
  try {
    // Startup failure must cancel all later device steps before lock admission.
    fs.writeFileSync(path.join(dir, 'fail-start'), '');
    assert.notEqual((await command('screen-state')).status, 0);
    assert.ok(!fs.existsSync(lockFile));
    fs.unlinkSync(path.join(dir, 'fail-start'));
    for (const mode of ['passive', 'mutation']) {
      const start = path.join(dir, mode + '-start');
      update({ logStartFile: start, logHoldMs: 30000, installStartFile: start, installHoldMs: 30000 });
      const before = records(daemonFile).length;
      const running = mode === 'passive'
        ? command('logs', ...androidApproved, '--seconds', '45', '--out', path.join(dir, 'killed.log'))
        : command('install', ...androidAccount, '--approved-card', androidInstallCard, '--artifact', apk, '--sha256', digest());
      await waitFor(() => fs.existsSync(start) && records(daemonFile).length >= before + 2, running);
      const holder = JSON.parse(fs.readFileSync(lockFile)).holders[0];
      process.kill(holder.pid, 'SIGKILL');
      assert.notEqual((await running).status, 0);
      const daemons = records(daemonFile).slice(before);
      assert.deepEqual(daemons.map(row => row.kind).sort(), ['auto-restart', 'startup']);
      for (const row of daemons) {
        process.kill(row.pid, 0);
        assert.equal(row.session, row.pid, 'fake daemon must escape the controller process group');
        assert.deepEqual(row.pins, [], 'native daemon inherited a kit lock');
      }
      await assertFree();
      lease('s21', { start: short() - (mode === 'passive' ? 60 : 120) });
      pass(await command('screen-state'));
      pass(await command('launch', ...androidApproved));
      const recovered = JSON.parse(fs.readFileSync(lockFile));
      assert.equal(recovered.holders.length, 0);
      await assertFree();
    }
    assert.ok(records(traceFile).every(row => row.free && row.pins.length === 0), 'ADB startup ran under a transport lock');

    // Positive control: deliberately pass both locked descriptors directly to
    // the fake daemon. Prove this fixture detects and retains escaped flocks.
    const before = records(daemonFile).length;
    const fds = [lockFile, lockFile + '.active'].map(file => fs.openSync(file, 'r+'));
    try {
      const control = spawnSync('python3', ['-B', '-c', `
import fcntl, os, sys
for fd in (3, 4):
    fcntl.flock(fd, fcntl.LOCK_EX)
    os.set_inheritable(fd, True)
os.execv(sys.argv[1], [sys.argv[1], 'start-server'])
`, path.join(bin, 'adb')], { env, stdio: ['ignore', 'pipe', 'pipe', ...fds], encoding: 'utf8' });
      assert.equal(control.status, 0, control.stderr);
    } finally { for (const fd of fds) fs.closeSync(fd); }
    await waitFor(() => records(daemonFile).length > before);
    const control = records(daemonFile).at(-1);
    assert.deepEqual(control.pins.sort(), [path.basename(lockFile), path.basename(lockFile) + '.active'].sort());
    const pinned = spawnSync('python3', ['-B', '-c', `
import fcntl, sys
with open(sys.argv[1], 'r+') as file:
    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
`, lockFile], { encoding: 'utf8' });
    assert.notEqual(pinned.status, 0, 'positive-control daemon must pin the flock');
    process.kill(control.pid, 'SIGTERM');
    terminated.add(control.pid);
    await assertFree();
  } finally {
    for (const child of children) child.kill('SIGTERM');
    await Promise.allSettled([...children].map(child => child.done));
    fs.writeFileSync(path.join(dir, 'stop-daemons'), '');
    await waitFor(() => records(daemonFile).every(row => terminated.has(row.pid)
      || fs.existsSync(path.join(dir, 'stopped-' + row.pid))));
  }
});
console.log('device-kit capture-fd scenarios passed');
