import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ackFile, readEvents } from '../lib/worker-events.mjs';
import { refreshBoard } from '../lib/task-board.mjs';
import { shellQuote } from '../lib/pipeline/presentation.mjs';
import { launchContract } from '../lib/launch-contract.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const launch = path.join(scripts, 'launch');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launch fixtures ')));
const env = { ...process.env, HOME: root, ORCH_ROOT: root, RULES_SHARED: path.join(root, '_shared'),
  ORCHESTRATOR_OWNER: '12345678-abcd-1234-abcd-123456789abc' };
const owner = env.ORCHESTRATOR_OWNER;
process.env.ORCH_ROOT = root;
process.env.RULES_SHARED = env.RULES_SHARED;
const run = promisify(execFile);
const cli = (...args) => run(launch, args, { env, timeout: 35_000 });
const eventual = async predicate => {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(50);
  }
  assert.fail('fixture did not reach its expected state');
};
const fakeWorker = path.join(root, 'fake-worker.mjs');
fs.writeFileSync(fakeWorker, `
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { lifecycle } from ${JSON.stringify(new URL('../lib/worker-events.mjs', import.meta.url).href)};
const [dir, providerMode] = process.argv.slice(2);
const name = path.basename(dir), thread = randomUUID();
const tracker = lifecycle({ name, project: 'fixture', account: 'fixture', followerCommand: 'start' });
if (providerMode === 'wait-to-publish') {
  for (let i = 0; i < 400 && !fs.existsSync(path.join(dir, 'publish-thread')); i++) await delay(50);
}
tracker.update({ thread });
console.log('thread=' + thread + ' turn=fixture');
if (providerMode === 'provider-live') {
  tracker.result('stalled', { mayRun: true });
  process.exitCode = 4;
} else {
  for (let i = 0; i < 2400 && !fs.existsSync(path.join(dir, 'finish')); i++) await delay(50);
  console.log('fixture completed');
}
`);
const quote = args => args.map(shellQuote).join(' ');
const tasks = [];
function fixture(name, command, providerMode) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  tasks.push(dir);
  const pick = { vendor: 'codex', account: 'fixture', model: 'gpt-6.1-sol', effort: 'high', sandbox: 'danger-full-access',
    command: command ?? quote(['node', fakeWorker, dir, ...(providerMode ? [providerMode] : [])]) };
  const contract = launchContract(pick, { cwd: dir, taskDir: dir, category: 'lookup', project: 'fixture', flags: { name } }, owner,
    { out: path.join(dir, 'codex-last.md'), log: path.join(dir, 'codex.jsonl') });
  const routeId = `route:${Buffer.from(name).toString('hex')}`;
  fs.mkdirSync(env.RULES_SHARED, { recursive: true });
  fs.appendFileSync(path.join(env.RULES_SHARED, 'route-log.jsonl'), JSON.stringify({ kind: 'route', routeId, launchContract: contract }) + '\n');
  fs.writeFileSync(path.join(dir, 'route.out'), JSON.stringify({ routeId, executable: true, pick, launchContract: contract, detachedLaunch: { taskDir: dir, owner } }));
  return dir;
}
const eventsFor = dir => readEvents().filter(row => row.name === path.basename(dir));
const receipts = dir => fs.readdirSync(path.join(dir, '.launches')).filter(name => name.endsWith('.json'))
  .map(name => JSON.parse(fs.readFileSync(path.join(dir, '.launches', name))));
const finish = dir => fs.writeFileSync(path.join(dir, 'finish'), '');

try {
  const unwatched = fixture('unwatched');
  await assert.rejects(cli(unwatched), /arm codex-worker watch/);
  assert.equal(eventsFor(unwatched).length, 0);

  // Represent an armed owner watcher in the isolated event store. Keep its
  // heartbeat outside the caller group that will be killed below.
  const watcher = path.join(env.RULES_SHARED, 'worker-watchers', path.basename(ackFile(owner), '.json') + '.claim');
  fs.mkdirSync(watcher, { recursive: true });
  const heartbeat = () => fs.writeFileSync(path.join(watcher, 'watcher.json'), JSON.stringify({ owner, pid: process.pid, t: Date.now() }));
  heartbeat();
  const refreshWatcher = setInterval(heartbeat, 5000);
  refreshWatcher.unref();

  for (const [field, value] of [['model', 'gpt-6.2-sol'], ['effort', 'xhigh'], ['sandbox', 'workspace-write'], ['account', 'trae']]) {
    const dir = fixture(`brief-mismatch-${field}`);
    fs.writeFileSync(path.join(dir, 'brief.md'), `${field}: ${value}\n`);
    await assert.rejects(cli(dir), error => /BRIEF_ROUTE_MISMATCH/.test(error.stderr) && /Fix:/.test(error.stderr));
    assert.equal(fs.existsSync(path.join(dir, '.launches')), false);
    assert.equal(eventsFor(dir).length, 0);
  }
  const edited = fixture('edited-command');
  const editedRoute = JSON.parse(fs.readFileSync(path.join(edited, 'route.out')));
  editedRoute.pick.command = 'exit 0';
  fs.writeFileSync(path.join(edited, 'route.out'), JSON.stringify(editedRoute));
  await assert.rejects(cli(edited), /ROUTE_LAUNCH_MISMATCH/);
  assert.equal(fs.existsSync(path.join(edited, '.launches')), false);
  const unrouted = fixture('unrouted');
  fs.unlinkSync(path.join(unrouted, 'route.out'));
  await assert.rejects(cli(unrouted), /UNROUTED_LAUNCH/);
  assert.equal(fs.existsSync(path.join(unrouted, '.launches')), false);
  console.log('PASS brief tuple mismatches, edited commands and unrouted tasks stop before reservation or provider work');

  const badBrief = fixture('bad-brief');
  fs.writeFileSync(path.join(badBrief, 'brief.md'), 'Run node scripts/test/route-scenarios.mjs. No push.');
  await assert.rejects(cli('--strict-brief', badBrief), error => {
    assert.match(error.stderr, /WARN .*brief\.md: suite entry:/);
    assert.match(error.stderr, /PID-only/);
    return /brief lint failed/.test(error.stderr);
  });
  assert.equal(fs.existsSync(path.join(badBrief, '.launches')), false);
  const advisory = await cli(badBrief);
  assert.match(advisory.stderr, /WARN .*brief\.md: suite entry:/);
  assert.match(advisory.stdout, /THREAD/);
  finish(badBrief);
  const goodBrief = fixture('good-brief');
  fs.writeFileSync(path.join(goodBrief, 'brief.md'), 'Run node scripts/test/run-all.mjs. PID-only stops. Local commits only; no push.');
  const strict = await cli('--strict-brief', goodBrief);
  assert.doesNotMatch(strict.stderr, /WARN/);
  assert.match(strict.stdout, /THREAD/);
  finish(goodBrief);

  const a = fixture('one');
  const b = fixture('two');
  const broken = fixture('broken', 'exit 17');
  const batch = await cli(a, broken, b).then(() => assert.fail('batch accepted failed member'), error => error);
  assert.equal(batch.code, 1);
  assert.match(batch.stderr, /broken.*exited 17/);
  assert.match(batch.stdout, /THREAD .*one.* thread=[a-f0-9-]+/);
  assert.match(batch.stdout, /THREAD .*two.* thread=[a-f0-9-]+/);
  assert.match(fs.readFileSync(path.join(a, 'launch.sh'), 'utf8'), /fake-worker\.mjs/);
  assert.match(fs.readFileSync(path.join(a, 'launch.log'), 'utf8'), /thread=.*turn=fixture/);
  await assert.rejects(cli(a), /may still be active/);
  assert.equal(receipts(a).length, 1);
  assert.ok(!fs.existsSync(path.join(a, 'finish')) && !fs.existsSync(path.join(b, 'finish')));
  const race = fixture('race');
  const raced = await Promise.allSettled([cli(race), cli(race)]);
  assert.equal(raced.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(receipts(race).length, 1);
  await cli('--relaunch', a);
  assert.equal(receipts(a).length, 2);
  assert.equal(new Set(eventsFor(a).map(row => row.runId)).size, 2);
  console.log('PASS detached batch isolates failures, refuses concurrent duplicates and permits explicit relaunch');

  const stall = fixture('provider-live', undefined, 'provider-live');
  await cli(stall);
  await eventual(() => receipts(stall).some(receipt => receipt.exit?.code === 4));
  await assert.rejects(cli(stall), /may still be active/);
  console.log('PASS duplicate guard retains provider work after the local follower exits');

  const survivor = fixture('survivor', undefined, 'wait-to-publish');
  const caller = spawn('/bin/bash', ['-c', '"$1" "$2"; wait', 'fixture-caller', launch, survivor],
    { detached: true, env, stdio: ['ignore', 'ignore', 'ignore'] });
  const callerExit = new Promise(resolve => caller.once('exit', resolve));
  try {
    await eventual(() => eventsFor(survivor).find(row => !row.thread && row.event === 'running'));
    process.kill(-caller.pid, 'SIGKILL');
    await callerExit;
    fs.writeFileSync(path.join(survivor, 'publish-thread'), '');
    await eventual(() => eventsFor(survivor).find(row => row.thread && row.event === 'running'));
    await assert.rejects(cli(survivor), /may still be active/);
    const board = await refreshBoard('fixture');
    assert.equal(board.tasks.find(task => task.id === 'survivor').state, 'running');
    finish(survivor);
    await eventual(() => eventsFor(survivor).find(row => row.event === 'finished'));
    await eventual(() => receipts(survivor).some(receipt => receipt.exit?.code === 0));
    assert.match(fs.readFileSync(path.join(survivor, 'launch.log'), 'utf8'), /fixture completed/);
    await cli(survivor);
    assert.equal(receipts(survivor).length, 2);
  } finally {
    try { process.kill(-caller.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  console.log('PASS caller-group SIGKILL preserves the worker, board tracking and final event');

  const minimal = fixture('minimal-path');
  for (const version of ['v2.0.0', 'v22.0.0']) {
    const bin = path.join(root, '.nvm', 'versions', 'node', version, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    if (version === 'v22.0.0') fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    else fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  }
  const minimalEnv = { ...env, PATH: '/usr/bin:/bin' };
  // Some Linux images ship system Node. This empty-bin fixture always checks
  // the nvm fallback by providing only the bootstrap's system utilities.
  const minimalBin = path.join(root, 'minimal-bin');
  fs.mkdirSync(minimalBin);
  for (const cmd of ['sort', 'tail', 'dirname']) {
    const { stdout } = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'fixture', cmd], { encoding: 'utf8' });
    fs.symlinkSync(stdout.trim(), path.join(minimalBin, cmd));
  }
  minimalEnv.PATH = minimalBin;
  const minimalRun = await run(launch, [minimal], { env: minimalEnv, timeout: 35_000 });
  assert.match(minimalRun.stdout, /THREAD .*minimal-path/);
  console.log('PASS nvm fallback selects the newest Node and supplies it to the routed command');

  const routed = path.join(root, 'from-route');
  fs.mkdirSync(routed);
  tasks.push(routed);
  const snapshot = path.join(root, 'snapshot.json');
  const raw = fs.readFileSync(new URL('./fixtures/free-trae-fresh-ttadk-2026-11-15.json', import.meta.url), 'utf8');
  fs.writeFileSync(snapshot, raw);
  // The fixture substitutes only the worker launcher. Routing and its audit
  // outputs use the real CLI with an immutable synthetic selection snapshot.
  const preload = path.join(root, 'launch-fixture.mjs');
  fs.writeFileSync(preload, `if (process.argv[1] === ${JSON.stringify(path.join(scripts, 'codex-worker.mjs'))}) {
  process.argv.splice(1, Infinity, ${JSON.stringify(fakeWorker)}, ${JSON.stringify(routed)});
  await import(${JSON.stringify(pathToFileURL(fakeWorker).href)});
  process.exit(0);
}\n`);
  const routeEnv = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, ROUTE_SNAPSHOT_FILE: snapshot,
    ROUTE_NOW: String(JSON.parse(raw).decisionAt), ROUTE_LOG: '1', ROUTE_LOG_FILE: path.join(root, 'route-log.jsonl') };
  const routeArgs = ['implement', '--project', 'fixture', '--name', 'from-route', '--impact', 'throwaway', '--cwd', routed, '--task-dir', routed];
  const direct = await run(launch, ['--route', ...routeArgs], { env: routeEnv, timeout: 35_000 });
  assert.match(direct.stdout, /THREAD .*from-route/);
  const captured = JSON.parse(fs.readFileSync(path.join(routed, 'route.out')));
  assert.equal(captured.detachedLaunch.taskDir, routed);
  assert.equal(captured.detachedLaunch.owner, owner);
  assert.match(fs.readFileSync(routeEnv.ROUTE_LOG_FILE, 'utf8'), /"kind":"route"/);
  const compat = await run(process.execPath, [path.join(scripts, 'route.mjs'), ...routeArgs], { env: routeEnv });
  assert.match(compat.stdout, /^  launch: /m);
  const dry = await run(process.execPath, [path.join(scripts, 'route.mjs'), ...routeArgs, '--dry', '--json'], { env: routeEnv, maxBuffer: 4 * 1024 * 1024 });
  assert.equal(JSON.parse(dry.stdout).detachedLaunch, undefined);
  console.log('PASS one-command routing saves its audited decision and preserves compatibility and dry previews');
} finally {
  for (const dir of tasks) {
    fs.writeFileSync(path.join(dir, 'publish-thread'), '');
    finish(dir);
  }
  for (const dir of tasks) {
    if (fs.existsSync(path.join(dir, '.launches'))) {
      await eventual(() => receipts(dir).every(receipt => !receipt.uncertain || receipt.exit));
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
}
