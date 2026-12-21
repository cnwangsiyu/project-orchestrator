import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { heavyCommandAllowed, gitSupportsNoLazyFetch, processScope, processTurnReaped, processWorkerEnv, reapProcessScope, recordProcessTurn, reapProcessTurn, recordedSessionCommand } from '../lib/worker-process.mjs';
import { deviceLeaseStamp } from '../res/device-lease.mjs';
import { runCursor } from '../lib/cursor-worker.mjs';
import { toolShell } from './fixtures/worker-process-shell.mjs';

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kit-turn-test-'));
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
  const noTaskDirectory = processScope({ cwd, shared, env, temp: null });
  assert.equal(path.dirname(noTaskDirectory.state), fs.realpathSync(os.tmpdir()));
  fs.rmdirSync(noTaskDirectory.state);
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
    assert.ok(alive(outside.pid), 'unrecorded sibling with the same cwd survives');
    assert.equal(records.filter(record => record.pid === outside.pid && record.event === 'worker-process-unowned'
      && record.reason === 'cwd-only' && record.cwd === fs.realpathSync(cwd)).length, 1);
    assert.ok(records.every(record => record.pid !== outside.pid || !record.signal));
    for (const [label, pid] of [['preexisting', preexisting.pid], ['foreign cwd', foreignOutside.pid], ['peer turn', peerPid], ['claimed', claimedPid], ['foreign descendant', foreignPid]]) {
      assert.ok(alive(pid), `${label} pid ${pid} survived: ${JSON.stringify(records.filter(record => record.pid === pid))}`);
      assert.ok(records.every(record => record.pid !== pid));
    }
    assert.equal((await toolShell(shell, 'exit 0', { cwd, env: scope.env })).status, 143, shell);
    fs.rmSync(claim, { recursive: true });
    assert.equal(await reapProcessScope(scope, { note: line => records.push(JSON.parse(line)) }), true);
    await waitFor(() => !alive(claimedPid));
    assert.ok(records.some(record => record.pid === claimedPid), 'expired claim and marker do not retain a process');
    for (const pid of [preexisting.pid, outside.pid, foreignOutside.pid, peerPid, foreignPid]) process.kill(pid, 'SIGKILL');
    fs.rmSync(peerScope.state, { recursive: true, force: true });
  }
  // Use a real res lease readback and the device stream supervisor, without a phone.
  const deviceScope = processScope({ cwd, shared, env, temp, project: 'fixture', task: 'job' });
  const holdPath = id => path.join(shared, 'locks', id + '.d');
  const takeFixture = (id, target, task) => {
    const hold = holdPath(id);
    const lease = { id, holder: 'fixture', target, policy: 'open', project: 'fixture', task,
      pid: process.pid, start: Math.floor(Date.now() / 1000), until: '+30m' };
    fs.appendFileSync(path.join(shared, 'resources.tsv'), `${id}\tdevice\t${lease.policy}\t${target}\tFixture\n`);
    fs.mkdirSync(hold);
    fs.writeFileSync(path.join(hold, 'info'), Object.entries({ by: lease.holder, host: os.hostname(), ...lease })
      .map(([key, value]) => `${key}\t${value}\n`).join(''));
    return { ...lease, ...deviceLeaseStamp(id, lease, fs.lstatSync(hold, { bigint: true })) };
  };
  const lease = takeFixture('iphone11', 'FAKEIOS11', 'job');
  const otherTask = takeFixture('iphone8', 'FAKEIOS8', 'other');
  const streamModule = new URL('../lib/device-observe-stream.mjs', import.meta.url).href;
  const [controller, controllerArgs] = recordedSessionCommand(deviceScope, process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    import { startStream } from ${JSON.stringify(streamModule)};
    const lease = ${JSON.stringify(lease)};
    const start = (value, onData) => startStream('/bin/sh', ['-c', 'printf "%s\\n" "$$"; exec /bin/sleep 90'], {
      checkLease: () => value, onData,
    });
    const managed = start(lease, (chunk, channel) => {
      if (channel === 'stdout') console.log(JSON.stringify({ managed: managed.pid, native: Number(chunk), stale: stale.pid,
        wrongTask: wrongTask.pid, unrelated: unrelated.pid }));
    });
    const stale = start(lease);
    const wrongTask = start(${JSON.stringify(otherTask)});
    const unrelated = spawn('/bin/sleep', ['90'], { detached: true, stdio: 'ignore' });
  `]);
  const deviceController = own(spawn(controller, controllerArgs, { cwd, env: deviceScope.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  deviceController.ref();
  let readyOutput = '', deviceError = '';
  deviceController.stdout.on('data', data => { readyOutput += data; });
  deviceController.stderr.on('data', data => { deviceError += data; });
  const { managed, native, stale, wrongTask, unrelated } = await waitFor(() => {
    assert.equal(deviceController.exitCode, null, deviceError);
    return readyOutput.includes('\n') && JSON.parse(readyOutput);
  });
  for (const pid of [managed, native, stale, wrongTask, unrelated]) processes.add(pid);
  const receiptFor = pid => path.join(deviceScope.state, fs.readdirSync(deviceScope.state).find(name => name.startsWith(`device-${pid}-`)));
  const staleFile = receiptFor(stale);
  const staleRecord = JSON.parse(fs.readFileSync(staleFile, 'utf8'));
  staleRecord.row.gen += '0'; // A stale generation cannot retain a reused PID.
  fs.writeFileSync(staleFile, JSON.stringify(staleRecord));
  const deviceEvents = [];
  const sweepDevice = () => reapProcessScope(deviceScope, { close: false, note: line => deviceEvents.push(JSON.parse(line)) });
  assert.equal(await sweepDevice(), true);
  for (const pid of [deviceController.pid, managed, native]) {
    assert.ok(alive(pid), 'live lease keeps the recorded helper, its native process and its controller');
    assert.ok(deviceEvents.every(event => event.pid !== pid || !event.signal));
  }
  for (const pid of [stale, wrongTask, unrelated]) {
    await waitFor(() => !alive(pid));
    assert.ok(deviceEvents.some(event => event.pid === pid && event.signal));
  }
  fs.rmSync(holdPath(lease.id), { recursive: true });
  assert.equal(await sweepDevice(), true);
  await waitFor(() => !alive(managed) && !alive(native));
  assert.ok(deviceEvents.some(event => event.pid === managed && event.signal), 'the same helper is reaped after lease removal');
  console.log('PASS recorded device stream and native child survive a live lease; stale and unrelated helpers do not');

  // Without a recorded seed/session, cwd is report-only even when no peer
  // registry exists or its overlapping scope has already ended.
  const scopeOnly = processScope({ cwd, shared, env, temp });
  const escapeOnly = own(spawn('/bin/sleep', ['90'], { cwd, detached: true, stdio: 'ignore' }));
  const unowned = [];
  assert.equal(await reapProcessScope(scopeOnly, { note: line => unowned.push(JSON.parse(line)) }), true);
  assert.ok(alive(escapeOnly.pid));
  assert.equal(unowned.filter(row => row.pid === escapeOnly.pid && row.event === 'worker-process-unowned').length, 1);
  assert.ok(unowned.every(row => row.pid !== escapeOnly.pid || !row.signal));
  const overlap = processScope({ cwd, shared, env, temp });
  const peerOverlap = processScope({ cwd, shared, env, temp });
  recordProcessTurn(peerOverlap, 'trae', 'overlap-peer', 'turn-1');
  const ambiguous = own(spawn('/bin/sleep', ['90'], { cwd, detached: true, stdio: 'ignore' }));
  assert.equal(await reapProcessScope(overlap, { note: () => {} }), true);
  assert.ok(alive(ambiguous.pid));
  fs.rmSync(peerOverlap.state, { recursive: true });
  assert.equal(await reapProcessScope(overlap, { note: () => {} }), true);
  assert.ok(alive(ambiguous.pid));
  process.kill(escapeOnly.pid, 'SIGKILL');
  process.kill(ambiguous.pid, 'SIGKILL');
  // Another suite's real nested run-all entrypoint shares the accepted source
  // cwd but has no connection to this scope's recorded sessions or descendants.
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const nestedScope = processScope({ cwd: source, shared, env, temp });
  const otherSuite = own(spawn(process.execPath, [fileURLToPath(new URL('./fixtures/worker-process-nested-suite.mjs', import.meta.url))],
    { cwd: source, env: { ...process.env, KIT_WORKER_PROCESS_SCOPE: '', KIT_WORKER_HYGIENE: '' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  otherSuite.ref();
  const otherExit = once(otherSuite, 'exit');
  let nestedError = '';
  otherSuite.stderr.setEncoding('utf8').on('data', data => { nestedError += data; });
  const [ready] = await Promise.race([once(otherSuite, 'message'), otherExit.then(result => [{ event: 'exited', result }])]);
  assert.equal(ready.event, 'nested-ready', nestedError);
  processes.add(ready.pid);
  const nestedRecords = [];
  assert.equal(await reapProcessScope(nestedScope, { note: line => nestedRecords.push(JSON.parse(line)) }), true);
  assert.ok(alive(otherSuite.pid));
  assert.ok(alive(ready.pid), 'nested run-all from another suite survives cleanup');
  assert.ok(nestedRecords.some(row => row.pid === ready.pid && row.event === 'worker-process-unowned'));
  assert.ok(nestedRecords.every(row => ![otherSuite.pid, ready.pid].includes(row.pid) || !row.signal));
  otherSuite.send('release');
  assert.deepEqual(await otherExit, [0, null], nestedError);
  const scope = processScope({ cwd, shared, env, temp });
  recordProcessTurn(scope, 'trae', 'thread-test', 'turn-1');
  await reapProcessTurn('trae', 'thread-test', 'unrelated-turn', shared);
  assert.ok(!fs.existsSync(path.join(scope.state, 'closed')));
  await reapProcessTurn('trae', 'thread-test', 'turn-1', shared);
  assert.ok(!fs.existsSync(scope.state));
  assert.match(fs.readFileSync(path.join(shared, 'worker-process-turns/trae/thread-test/turn-1.json'), 'utf8'), /reapedAt/);
  for (const shell of shells) {
    const session = { account: 'trae', thread: `notify-${path.basename(shell)}` };
    const options = { cwd, shared, env, temp, session };
    const loaded = processScope(options);
    const { account, thread } = session;
    recordProcessTurn(loaded, account, thread, 'prompt');
    const tool = command => toolShell(shell, command, { cwd, env: loaded.env });
    const startOrphan = async () => {
      const result = await tool('(exec /bin/sleep 90) </dev/null >/dev/null 2>&1 & printf %s "$!"');
      assert.equal(result.status, 0, result.stderr);
      const pid = Number(result.stdout);
      assert.ok(pid > 1 && alive(pid));
      processes.add(pid);
      return pid;
    };
    const oldPid = await startOrphan();
    const completedAt = Math.floor(Date.now() / 1000) + 1;
    await sleep(completedAt * 1000 - Date.now() + 60);
    // The runtime has started a task-notification turn on the same shell
    // environment, without first asking the launcher for a new scope.
    const nextPid = await startOrphan();
    assert.equal(await reapProcessTurn(account, thread, 'prompt', shared, { completedAt }), true);
    await waitFor(() => !alive(oldPid));
    assert.ok(alive(nextPid), 'a late terminal sweep must not signal the notification turn');
    assert.equal((await tool('exit 0')).status, 0, 'notification turn can still start tools after predecessor cleanup');
    const resumed = processScope(options);
    assert.equal(resumed.state, loaded.state, 'a prompt joining the notification turn retains runtime ownership');
    assert.notEqual(processScope({ ...options, session: { ...session, thread: 'different-thread' } }).state, loaded.state);
    recordProcessTurn(resumed, account, thread, 'notification');
    const nextEnd = Math.floor(Date.now() / 1000) + 1;
    await sleep(nextEnd * 1000 - Date.now() + 60);
    assert.equal(await reapProcessTurn(account, thread, 'notification', shared, { completedAt: nextEnd }), true);
    await waitFor(() => !alive(nextPid));
    assert.equal((await tool('exit 0')).status, 0, 'a later notification can reuse the still-loaded shell');
  }
  console.log('PASS TRAE notification turns retain shell admission and process ownership across terminal sweeps');
  const fixture = name => fileURLToPath(new URL(`./fixtures/worker-process-${name}.mjs`, import.meta.url));
  const claude = spawnSync(process.execPath, [path.join(source, 'scripts/launch-claude-worker.mjs'),
    JSON.stringify({ name: 'claude-reaper-fixture' }), process.execPath, fixture('claude'), '--bg', 'fixture'],
  { cwd, env: { ...env, ORCHESTRATOR_OWNER: '', CLAUDE_PROJECT_DIR: '', HOME: temp }, encoding: 'utf8', timeout: 15000 });
  assert.equal(claude.status, 0, claude.stderr);
  const { thread, settings, orphan } = JSON.parse(fs.readFileSync(path.join(cwd, 'claude-fixture.json'), 'utf8'));
  processes.add(orphan);
  assert.ok(alive(orphan), 'background launch returning does not reap a live worker');
  const toolEnv = { ...env, ...settings.env, CLAUDE_PROJECT_DIR: '' };
  const hookEnv = { ...toolEnv, CLAUDE_PROJECT_DIR: cwd };
  const otherHook = own(spawn('/bin/bash', ['-c', 'exec /bin/sleep 60'], { cwd, env: hookEnv, stdio: 'ignore' }));
  const hook = (event, session_id = thread, extra) => {
    const command = settings.hooks[event][0].hooks[0].command;
    const result = spawnSync('/bin/bash', ['-c', command], { cwd, env: hookEnv, encoding: 'utf8', timeout: 15000,
      input: JSON.stringify({ session_id, hook_event_name: event, ...extra }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stderr;
  };
  hook('Stop', 'another-session');
  hook('Stop', thread, { agent_id: 'subagent' });
  assert.ok(alive(orphan), 'wrong session and agent stops do not touch the scope');
  hook('Stop');
  await waitFor(() => !alive(orphan));
  assert.ok(alive(otherHook.pid), 'parallel hook shell is not a Bash tool');
  assert.ok(!fs.readdirSync(settings.env.KIT_WORKER_PROCESS_SCOPE).some(name => name.startsWith('root-')),
    'a completed Bash session does not leave a seed for later SID reuse');
  const next = await toolShell('/bin/bash', '(exec /bin/sleep 60) </dev/null >/dev/null 2>&1 & printf %s "$!"', { cwd, env: toolEnv });
  assert.equal(next.status, 0, next.stderr);
  const nextPid = Number(next.stdout);
  processes.add(nextPid);
  assert.ok(alive(nextPid), 'a later turn can still open Bash sessions after Stop');
  hook('SessionEnd');
  await waitFor(() => !alive(nextPid));
  assert.ok(!fs.existsSync(settings.env.KIT_WORKER_PROCESS_SCOPE));
  assert.ok(alive(otherHook.pid));
  hook('SessionEnd');
  assert.equal((await toolShell('/bin/bash', 'exit 0', { cwd, env: toolEnv })).status, 143);
  console.log('PASS Claude worker-scoped Stop/SessionEnd reap background Bash without touching other hooks or closing later turns');

  process.env.RULES_SHARED = shared;
  process.env.RES_DIR = shared;
  process.env.UNRELATED_WORKER_ENV = 'do not forward';
  const prefix = path.join(shared, 'cursor-worker');
  const agentDir = path.join(prefix, 'versions/2026.12.02-8b70b6c');
  for (const dir of ['bin', 'tmp', 'fixture-state']) fs.mkdirSync(path.join(prefix, dir), { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const bin = path.join(prefix, 'bin/run-cursor');
  fs.copyFileSync(path.join(source, 'scripts/run-cursor-worker.sh'), bin);
  fs.chmodSync(bin, 0o700);
  fs.writeFileSync(path.join(prefix, 'state-path'), path.join(prefix, 'fixture-state') + '\n');
  fs.writeFileSync(path.join(agentDir, 'cursor-agent'), `#!/bin/sh\nexec "${process.execPath}" "${fixture('cursor')}" "$@"\n`, { mode: 0o700 });
  for (const prompt of ['finish', 'cancel']) {
    const opts = { cwd, model: 'gpt-6.2-sol', effort: 'high', sandbox: 'read-only', log: path.join(temp, `cursor-${prompt}.log`),
      out: path.join(temp, `cursor-${prompt}.txt`) };
    const pidFile = path.join(cwd, 'cursor-pids.json'), runId = `cursor-test-${prompt}`;
    const run = runCursor({ bin, opts, runId, prompt, tracker: { set() {}, update() {} }, claim: { thread() {}, child() {} }, onThread() {} });
    const pids = await waitFor(() => {
      try { return JSON.parse(fs.readFileSync(pidFile, 'utf8')); } catch {}
    });
    for (const name of ['plain', 'claimed', 'shell']) if (pids[name]) processes.add(pids[name]);
    if (prompt === 'cancel') process.kill(process.pid, 'SIGTERM');
    const result = await run;
    assert.equal(pids.leakedEnv, false);
    assert.equal(pids.recordedRoots, 2, 'both provider session and independent Bash session are recorded');
    assert.equal(result.exit, prompt === 'cancel' ? 143 : 0, result.final);
    assert.equal(result.cleanupConfirmed, true);
    assert.equal(processTurnReaped('cursor', 'oneshot', runId), true);
    await waitFor(() => !alive(pids.shell) && !alive(pids.plain));
    assert.ok(alive(pids.claimed), 'live res claim survives even inside the provider session and holding both streams');
    process.kill(pids.claimed, 'SIGKILL');
    fs.unlinkSync(pidFile);
  }
  console.log('PASS Cursor installed wrapper and exact-turn cleanup on success and cancellation with a live res claim');
  console.log(`worker process fixtures passed (${shells.map(file => path.basename(file)).join(', ')})`);
} finally {
  for (const pid of processes) if (pid && alive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  fs.rmSync(temp, { recursive: true, force: true });
}
