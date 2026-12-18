import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { heavyCommandAllowed, gitSupportsNoLazyFetch, processScope, processWorkerEnv, reapProcessScope, recordProcessTurn, reapProcessTurn } from '../lib/worker-process.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-turn-test-'));
const shared = path.join(temp, 'res'), cwd = path.join(temp, 'tasks/job/worktree');
const foreignCwd = path.join(temp, 'tasks/foreign/worktree');
const tools = path.join(temp, 'tools');
for (const directory of [shared, cwd, foreignCwd, tools]) fs.mkdirSync(directory, { recursive: true });
const script = (name, text) => fs.writeFileSync(path.join(tools, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
const executable = (...args) => spawnSync(args[0], args.slice(1), { encoding: 'utf8', timeout: 5000 });
const waitFor = async test => {
  for (let i = 0; i < 100; i++) { const found = test(); if (found) return found; await sleep(30); }
  assert.fail('process fixture deadline exceeded');
};
const alive = pid => {
  const result = executable('/bin/ps', '-p', String(pid), '-o', 'stat=');
  return result.status === 0 && !result.stdout.trim().startsWith('Z');
};
const shells = ['/bin/bash', '/bin/zsh'].filter(file => fs.existsSync(file));
const processes = new Set();
const own = child => { processes.add(child.pid); child.unref(); return child; };
const note = [];
const env = processWorkerEnv({ ...process.env, PATH: `${tools}:${process.env.PATH}`, RES_DIR: shared, RULES_SHARED: shared,
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.abbrev', GIT_CONFIG_VALUE_0: '12' }, { probe: () => true, note: line => note.push(line) });
const physical = { hostname: 'Bytedances-Mac-mini-main.local', load5: 10, cores: 10, note: line => note.push(line) };
try {
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_VALUE_0, '12');
  assert.equal(env.GIT_CONFIG_KEY_1, 'maintenance.auto');
  assert.equal(env.GIT_CONFIG_VALUE_1, 'false');
  assert.equal(env.GIT_CONFIG_KEY_2, 'gc.auto');
  assert.equal(env.GIT_CONFIG_VALUE_2, '0');
  assert.equal(env.GIT_NO_LAZY_FETCH, '1');
  assert.equal(processWorkerEnv({ PATH: '/bin' }, { probe: () => false, note: line => note.push(line) }).GIT_NO_LAZY_FETCH, undefined);
  assert.match(note.pop(), /skipping GIT_NO_LAZY_FETCH/);
  assert.equal(gitSupportsNoLazyFetch(env, (_, args) => args.length === 1 ? 'git version 2.54.0' : 'git version 2.54.0'), true);
  assert.equal(gitSupportsNoLazyFetch(env, () => 'git version 2.42.0'), false);
  assert.equal(heavyCommandAllowed('bazel', { ...physical, env: {} }), false);
  assert.match(note.pop(), /res place \/ res claim-any/);
  assert.equal(heavyCommandAllowed('bazel', { ...physical, env: { RES_CLAIM_ID: 'heavy-build-5' } }), true);
  assert.equal(note.length, 0);
  assert.equal(heavyCommandAllowed('bazel', { ...physical, env: { KIT_WORKER_LOCAL_ONLY: '1' } }), true);
  assert.match(note.pop(), /local-only override/);
  assert.equal(heavyCommandAllowed('bazel', { ...physical, hostname: 'other-mini', env: {} }), true);
  assert.equal(heavyCommandAllowed('bazel', { ...physical, load5: 9.999, env: {} }), true);
  assert.equal(note.length, 0);

  script('gtimeout', 'printf "timeout:%s %s %s\\n" "$1" "$2" "$3"; shift 3; exec "$@"');
  for (const command of ['nm', 'otool', 'llvm-nm', 'llvm-objdump', 'dsymutil', 'xcodebuild', 'gradle', 'gradlew', 'bazel']) {
    script(command, 'printf "tool:<%s>\\n" "$1"; exit 17');
    const run = extra => spawnSync(command, ['with spaces'], { encoding: 'utf8', env: { ...env, ...extra }, timeout: 5000 });
    const wrapped = run({ RES_CLAIM_ID: 'heavy-build-1', KIT_WORKER_INSPECT_TIMEOUT_SECONDS: '19' });
    assert.equal(wrapped.status, 17, wrapped.stderr);
    assert.equal(wrapped.stderr, '');
    if (['nm', 'otool', 'llvm-nm', 'llvm-objdump', 'dsymutil'].includes(command)) {
      assert.equal(wrapped.stdout, 'timeout:-k 5 19\ntool:<with spaces>\n');
      assert.equal(run({ RES_CLAIM_ID: '', KIT_WORKER_INSPECT_TIMEOUT_SECONDS: '19' }).stdout,
        'timeout:-k 5 300\ntool:<with spaces>\n');
    } else assert.equal(wrapped.stdout, 'tool:<with spaces>\n');
  }
  for (const shell of shells) {
    const preexisting = own(spawn('/bin/sleep', ['90'], { cwd, stdio: 'ignore' }));
    // Cross the Linux kernel tick before sampling the turn boundary.
    await sleep(60);
    const scope = processScope({ cwd, taskDir: path.dirname(cwd), shared, env, temp });
    const outside = own(spawn('/bin/sleep', ['90'], { cwd, stdio: 'ignore', detached: true }));
    const foreignOutside = own(spawn('/bin/sleep', ['90'], { cwd: foreignCwd, stdio: 'ignore', detached: true }));
    const peerScope = processScope({ cwd: foreignCwd, shared, env, temp });
    recordProcessTurn(peerScope, 'trae', 'peer-thread', path.basename(shell));
    const peerFile = path.join(cwd, 'peer-' + path.basename(shell));
    const peer = own(spawn(shell, ['-c', 'printf "%s" "$$" > "$1"; exec /bin/sleep 90', 'peer-shell', peerFile],
      { cwd, env: peerScope.env, stdio: ['ignore', 'ignore', 'pipe'] }));
    let peerError = '';
    peer.stderr.setEncoding('utf8').on('data', data => { peerError += data; });
    const peerPid = await waitFor(() => {
      assert.equal(peer.exitCode, null, `peer shell ${shell}: ${peerError}`);
      try { return Number(fs.readFileSync(peerFile, 'utf8')); } catch {}
    });
    processes.add(peerPid);
    const start = (dir, name, command) => {
      const file = path.join(dir, `${path.basename(shell)}-${name}`);
      const child = own(spawn(shell, ['-c', command, 'tool-shell', file], { cwd: dir, env: scope.env, stdio: 'ignore' }));
      return { child, row: () => Number(fs.readFileSync(file, 'utf8')) };
    };
    const orphanFile = path.join(cwd, 'orphan');
    const exited = spawn(shell, ['-c', '(trap "" TERM; exec /bin/sleep 90) </dev/null >/dev/null 2>&1 & printf "%s" "$!" > "$1"', 'tool-shell', orphanFile],
      { cwd, env: scope.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    exited.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    assert.deepEqual(await once(exited, 'close'), [0, null], `${shell}: ${stderr}`);
    const orphan = Number(fs.readFileSync(orphanFile, 'utf8'));
    processes.add(orphan);
    assert.ok(alive(orphan));
    const claimed = start(cwd, 'claimed', 'printf "%s" "$$" > "$1"; while [ ! -f "$1-ready" ]; do /bin/sleep 0.03; done; worker-detach heavy-build-3 || exit; exec /bin/sleep 90');
    const claimedPid = await waitFor(() => { try { return claimed.row(); } catch {} });
    processes.add(claimedPid);
    const claim = path.join(shared, 'locks/heavy-build-3.d');
    fs.mkdirSync(claim, { recursive: true });
    fs.writeFileSync(path.join(claim, 'lease.json'), JSON.stringify({ host: os.hostname(), pid: claimedPid, generation: 'fixture', start: Date.now() / 1000 }));
    fs.writeFileSync(path.join(cwd, `${path.basename(shell)}-claimed-ready`), '');
    await waitFor(() => fs.existsSync(path.join(scope.state, `watch-${claimedPid}.json`)));
    const foreign = start(cwd, 'foreign', `cd ${JSON.stringify(foreignCwd)}; printf "%s" "$$" > "$1"; exec /bin/sleep 90`);
    const foreignPid = await waitFor(() => { try { return foreign.row(); } catch {} });
    processes.add(foreignPid);
    const records = [];
    assert.equal(await reapProcessScope(scope, { note: line => records.push(JSON.parse(line)) }), true);
    await waitFor(() => !alive(orphan));
    assert.ok(records.some(record => record.pid === orphan && record.signal === 'SIGTERM' && record.cwd === fs.realpathSync(cwd)));
    assert.ok(records.some(record => record.pid === orphan && record.signal === 'SIGKILL'));
    await waitFor(() => !alive(outside.pid));
    assert.ok(records.some(record => record.pid === outside.pid && record.cwd === fs.realpathSync(cwd)));
    for (const [label, pid] of [['preexisting', preexisting.pid], ['foreign cwd', foreignOutside.pid], ['peer turn', peerPid], ['claimed', claimedPid], ['foreign descendant', foreignPid]]) {
      assert.ok(alive(pid), `${label} pid ${pid} survived: ${JSON.stringify(records.filter(record => record.pid === pid))}`);
      assert.ok(records.every(record => record.pid !== pid));
    }
    assert.equal(spawnSync(shell, ['-c', 'exit 0'], { cwd, env: scope.env, timeout: 5000 }).status, 143);
    fs.rmSync(claim, { recursive: true });
    assert.equal(await reapProcessScope(scope, { note: line => records.push(JSON.parse(line)) }), true);
    await waitFor(() => !alive(claimedPid));
    assert.ok(records.some(record => record.pid === claimedPid), 'expired claim and marker do not retain a process');
    for (const pid of [preexisting.pid, foreignOutside.pid, peerPid, foreignPid]) process.kill(pid, 'SIGKILL');
    fs.rmSync(peerScope.state, { recursive: true, force: true });
  }
  // Cwd recovery works without any shell receipt; overlapping live workers
  // conservatively protect cwd-only candidates until their ownership is known.
  const scopeOnly = processScope({ cwd, shared, env, temp });
  const escapeOnly = own(spawn('/bin/sleep', ['90'], { cwd, detached: true, stdio: 'ignore' }));
  assert.equal(await reapProcessScope(scopeOnly, { note: () => {} }), true);
  await waitFor(() => !alive(escapeOnly.pid));
  const overlap = processScope({ cwd, shared, env, temp });
  const peerOverlap = processScope({ cwd, shared, env, temp });
  recordProcessTurn(peerOverlap, 'trae', 'overlap-peer', 'turn-1');
  const ambiguous = own(spawn('/bin/sleep', ['90'], { cwd, detached: true, stdio: 'ignore' }));
  assert.equal(await reapProcessScope(overlap, { note: () => {} }), true);
  assert.ok(alive(ambiguous.pid));
  fs.rmSync(peerOverlap.state, { recursive: true });
  assert.equal(await reapProcessScope(overlap, { note: () => {} }), true);
  await waitFor(() => !alive(ambiguous.pid));
  const scope = processScope({ cwd, shared, env, temp });
  recordProcessTurn(scope, 'trae', 'thread-test', 'turn-1');
  await reapProcessTurn('trae', 'thread-test', 'unrelated-turn', shared);
  assert.ok(!fs.existsSync(path.join(scope.state, 'closed')));
  await reapProcessTurn('trae', 'thread-test', 'turn-1', shared);
  assert.ok(!fs.existsSync(scope.state));
  assert.match(fs.readFileSync(path.join(shared, 'worker-process-turns/trae/thread-test/turn-1.json'), 'utf8'), /reapedAt/);
  console.log(`worker process fixtures passed (${shells.map(file => path.basename(file)).join(', ')})`);
} finally {
  for (const pid of processes) if (pid && alive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
