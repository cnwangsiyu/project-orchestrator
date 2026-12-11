import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { migrate, prepareRelease, activateRelease, collect } from '../lib/kit-releases.mjs';
import { reconcileHubDispatch } from '../lib/hub-dispatch.mjs';
import { writeHubRuntime, readHubRuntime, hubCodeStatus, readLiveHubCode } from '../lib/hub-revision.mjs';
import { releaseHasTurns, pinKitTurn } from '../lib/kit-turn-pins.mjs';
import { cleanupTerminalLeases } from '../lib/worker-terminal-cleanup.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hot-switch-')));
const seed = path.join(home, 'seed'), live = path.join(home, '.agents/skills/project-orchestrator');
const shared = path.join(home, '.claude/orchestrator/_shared');
const env = { ...process.env, HOME: home, RES_DIR: shared, RULES_SHARED: shared, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'commit.gpgsign=false', '-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
let child;
const savedPath = process.env.PATH;
try {
  fs.mkdirSync(path.join(seed, 'scripts'), { recursive: true });
  fs.cpSync(path.join(scripts, 'lib'), path.join(seed, 'scripts/lib'), { recursive: true });
  fs.writeFileSync(path.join(seed, 'scripts/codex-worker.mjs'), `import fs from 'node:fs';
import {fileURLToPath} from 'node:url'; import {enterCurrentWorker} from './lib/hub-dispatch.mjs';
import {admitHubTurn} from './lib/hub-admission.mjs';
const script=fileURLToPath(import.meta.url); await enterCurrentWorker(script,process.argv.slice(2));
const revision=fs.readFileSync(new URL('../marker',import.meta.url),'utf8'); let clear;
await admitHubTurn(process.env.HOME,'ws://127.0.0.1:1','fixture-thread',async()=>({turn:{id:'fixture-turn'}}),(_id,release)=>{clear=release;},script);
if(process.connected){process.send({ready:true,revision,pid:process.pid}); await new Promise(resolve=>process.once('message',resolve));}
console.log(revision); clear(); if(process.connected)process.disconnect();`);
  git(seed, 'init', '-b', 'main');
  const commit = marker => { fs.writeFileSync(path.join(seed, 'marker'), marker); git(seed, 'add', '.'); git(seed, 'commit', '-qm', marker); return git(seed, 'rev-parse', 'HEAD'); };
  const a = commit('A'); fs.mkdirSync(path.dirname(live), { recursive: true }); git(home, 'clone', '-q', seed, live); git(live, 'checkout', '--detach', a);
  const b = commit('B'), c = commit('C'), d = commit('D');
  const installation = migrate(live);
  prepareRelease(installation, seed, b); activateRelease(installation, a, b);
  const oldEntry = path.join(installation.store, 'trees', b, 'scripts/codex-worker.mjs');
  writeHubRuntime(home, 'fixture', { pid: process.pid, childPid: process.pid, revision: b, startedAt: Date.now(), startedTick: '1', hub: 'ws://127.0.0.1:1', entry: path.join(live, 'scripts/codex-worker.mjs') });
  child = fork(oldEntry, [], { env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let output = ''; child.stdout.on('data', part => { output += part; }); child.stderr.resume();
  const ready = (await once(child, 'message'))[0]; assert.equal(ready.revision, 'B');
  assert.equal(releaseHasTurns(installation.store, b), true);
  for (const [from, to] of [[b, c], [c, d]]) {
    prepareRelease(installation, seed, to); activateRelease(installation, from, to);
    const receipt = reconcileHubDispatch(home, live); assert.deepEqual(receipt.accounts, ['fixture']);
    assert.equal(readHubRuntime(home, 'fixture').pid, process.pid);
    assert.equal(readHubRuntime(home, 'fixture').childPid, process.pid);
  }
  const status = hubCodeStatus(home, 'fixture', { live: readLiveHubCode(live) });
  assert.equal(status.loadedRevision, b); assert.equal(status.dispatchRevision, d); assert.equal(status.stale, false);
  assert.equal(child.exitCode, null, 'SWITCH never stops the in-flight turn');
  const fresh = execFileSync(process.execPath, [oldEntry], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(fresh.trim(), 'D', 'new turn through an old pinned launcher selects the live revision');
  const record = path.join(installation.store, 'records', b + '.json');
  const prior = JSON.parse(fs.readFileSync(record));
  fs.writeFileSync(record, JSON.stringify({ ...prior, lastUse: 1, boot: '00000000-0000-0000-0000-000000000000' }));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  for (const name of ['pgrep', 'lsof']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  process.env.PATH = bin + ':' + savedPath;
  assert.match(collect(installation, 1).join(), /retain \(running or unconfirmed turns\)/);
  const ended = once(child, 'exit'); child.send('complete'); assert.equal((await ended)[0], 0); child = null;
  assert.equal(output.trim(), 'B', 'old turn completes with its original code');
  assert.equal(releaseHasTurns(installation.store, b), false);
  assert.match(collect(installation, 1).join(), new RegExp('would collect ' + b));
  child = fork(oldEntry, [], { env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ipcReady = (await once(child, 'message'))[0]; assert.equal(ipcReady.revision, 'D');
  const ipcEnded = once(child, 'exit'); child.send('complete'); assert.equal((await ipcEnded)[0], 0); child = null;
  const unknown = pinKitTurn(oldEntry, 'lost-thread');
  assert.equal(releaseHasTurns(installation.store, b), true, 'lost start acknowledgement retains the tree'); unknown.clear();
  console.log('PASS hot switch: in-flight turn completes; new turn uses live revision; app-server PID retained; old tree pins drain before GC');

  fs.mkdirSync(path.join(shared, 'locks'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'resources.tsv'), 'phone\tdevice\topen\tfixture\nbox\tremote\topen\tfixture\nforeign\tdevice\topen\tfixture\n');
  const writeHold = (id, task = 'fixture', holder = 'fixture-holder') => {
    const dir = path.join(shared, 'locks', id + '.d'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'info'), `by\t${holder}\nproject\tfixture\ntask\t${task}\npid\t2147483647\nhost\t${os.hostname()}\nstart\t1\n`);
  };
  writeHold('phone'); writeHold('box'); writeHold('foreign', 'other', 'other-holder');
  const calls = [];
  const options = { confirmed: true, alive: () => false, res: 'fixture-res',
    restoreDevice: async () => ({ status: 'UNVERIFIED', reason: 'fixture readback unavailable' }),
    registry: () => [{ slot: 'box' }], confirm: async () => ({ clean: true }),
    holdRead: row => ({ text: fs.readFileSync(path.join(shared, 'locks', row.slot + '.d/info'), 'utf8') }),
    run: async (_exe, args) => { calls.push(args); fs.rmSync(path.join(shared, 'locks', args[1] + '.d'), { recursive: true }); } };
  const metadata = { shared, by: 'fixture-holder', project: 'fixture', task: 'fixture' };
  assert.deepEqual((await cleanupTerminalLeases(metadata, { ...options, confirmed: false })).returned, []);
  assert.deepEqual((await cleanupTerminalLeases(metadata, { ...options, toolsRunning: true })).returned, []);
  const cleaned = await cleanupTerminalLeases(metadata, options);
  assert.deepEqual(cleaned.returned.map(row => row.id).sort(), ['box', 'phone']); assert.equal(cleaned.complete, true);
  assert.ok(calls.every(args => args.includes('--expect-hold') && !args.includes('--force')));
  assert.ok(fs.existsSync(path.join(shared, 'locks/foreign.d')));
  writeHold('phone');
  const held = await cleanupTerminalLeases(metadata, { ...options, alive: () => true });
  assert.equal(held.returned.length, 0); assert.equal(held.retained.length, 1);
  const restoreCalls = [], restoreOptions = { ...options, run: async (_exe, args) => {
    restoreCalls.push(args);
    if (args[0] === 'device') {
      assert.equal(args[1], 'safe-state');
      if (args.includes('--snapshot')) fs.writeFileSync(args[args.indexOf('--snapshot') + 1], JSON.stringify({ fields: {}, device: 'phone' }));
      else {
        assert.ok(fs.existsSync(args[args.indexOf('--restore') + 1]));
        fs.writeFileSync(args[args.indexOf('--receipt') + 1], JSON.stringify({ observation: 'UNVERIFIED' }));
      }
      return { stdout: 'fixture safe-state', stderr: '' };
    }
    fs.rmSync(path.join(shared, 'locks', args[1] + '.d'), { recursive: true });
    return { stdout: 'returned', stderr: '' };
  } };
  delete restoreOptions.restoreDevice;
  const restored = await cleanupTerminalLeases(metadata, restoreOptions);
  assert.equal(restored.returned.length, 1);
  assert.deepEqual(restoreCalls.map(args => args[0]), ['device', 'device', 'return']);
  assert.ok(fs.existsSync(restored.returned[0].baseline.receipt));
  fs.rmSync(restored.returned[0].baseline.directory, { recursive: true });
  const guard = path.join(shared, 'locks/guard.d'); fs.mkdirSync(guard);
  fs.appendFileSync(path.join(shared, 'resources.tsv'), 'guard\tlocal\topen\t-\tfixture\n');
  const guardInfo = path.join(guard, 'info'); fs.writeFileSync(guardInfo, 'by\tfixture-holder\nstart\t1\n');
  const res = path.join(scripts, 'res/res');
  assert.throws(() => execFileSync(res, ['return', 'guard', '--by', 'fixture-holder', '--expect-hold', '0'.repeat(64)], { env, stdio: 'pipe' }));
  assert.ok(fs.existsSync(guard), 'changed lease digest cannot remove a hold');
  const exact = createHash('sha256').update(fs.readFileSync(guardInfo)).digest('hex');
  execFileSync(res, ['return', 'guard', '--by', 'fixture-holder', '--expect-hold', exact], { env, stdio: 'pipe' });
  assert.equal(fs.existsSync(guard), false, 'exact lease returned by the real controller');
  console.log('PASS interrupted cleanup: confirmed dead device/devbox holders returned with readback; active, unknown, foreign holders retained');
} finally {
  process.env.PATH = savedPath;
  if (child && child.exitCode === null) { const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended; }
  const writable = dir => { fs.chmodSync(dir, 0o700); for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) writable(path.join(dir, entry.name)); };
  writable(home); fs.rmSync(home, { recursive: true, force: true });
}
