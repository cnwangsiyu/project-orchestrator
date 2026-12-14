#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonicalPath } from './lib/launch-paths.mjs';
import { parseTaskSpec } from './lib/pipeline/taskspec.mjs';
import { taskContext } from './lib/route-data.mjs';
import { processIdentity, sameProcessIdentity } from './lib/process-identity.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './lib/shared-file.mjs';
import { lintBriefFile } from './lib/brief-lint.mjs';
import { hasWatcher, inbox, readEvents, resolveOwner, validWorkerIdentifier } from './lib/worker-events.mjs';
import { readRecords, rulesLog, compareLaunch } from './lib/global-rules.mjs';
import { contractError, commandHash, repairLaunch, validateTaskContract, assertBriefTuple, assertArtifactContract } from './lib/launch-contract.mjs';

const self = fs.realpathSync(fileURLToPath(import.meta.url));
const routeCli = path.join(path.dirname(self), 'route.mjs');
const exec = promisify(execFile);
const waitMs = 30_000;
const usage = `Usage:
  scripts/launch [--relaunch] [--strict-brief] TASK_DIR...
  scripts/launch [--relaunch] [--strict-brief] --route CATEGORY ... --cwd WORKSPACE --task-dir TASK_DIR
Batch input: save each executable route.mjs --json result as TASK_DIR/route.out.
Keep an owner-scoped codex-worker watch armed for the routed owner.
--relaunch explicitly permits another attempt even if one may still be active.
--strict-brief refuses brief lint warnings before reserving or starting an attempt.`;
const readJson = file => JSON.parse(readRegularFile(file));
const publish = (file, value) => replaceRegularFile(file, JSON.stringify(value) + '\n');
const attemptFor = row => row.launcher?.env?.ORCHESTRATOR_LAUNCH_ID;
const attemptsIn = dir => fs.readdirSync(dir).filter(name => /^[a-f0-9-]{36}\.json$/.test(name));
const verifyWatch = owner => {
  if (!owner || !hasWatcher(owner)) throw Error('arm codex-worker watch for the routed owner before launch');
};

function reserve(taskDir, relaunch, attempt) {
  const dir = path.join(taskDir, '.launches');
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (fs.realpathSync.native(dir) !== dir) throw Error('attempt directory must be local to the task directory');
  return withLock(path.join(dir, 'dispatch'), () => {
    if (!relaunch) {
      const events = readEvents();
      for (const name of attemptsIn(dir)) {
        const prior = readJson(path.join(dir, name));
        const unsettled = prior.owner && inbox(events, prior.owner).running.some(row => attemptFor(row) === prior.id);
        if (sameProcessIdentity(prior.process) || prior.uncertain || unsettled) {
          throw Error(`attempt ${prior.id} may still be active (pid=${prior.process.pid}); inspect worker events before --relaunch`);
        }
      }
    }
    const file = path.join(dir, `${attempt.id}.json`);
    replaceRegularFile(file, JSON.stringify(attempt) + '\n', { exclusive: true });
    return file;
  }, { ownerPid: true, timeoutMs: 1000 });
}

function openLog(file) {
  const { O_CREAT, O_APPEND, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_CREAT | O_APPEND | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) {
    fs.closeSync(fd);
    throw Error('launch.log must be a single-link regular file');
  }
  return fd;
}

async function supervise(taskDir, relaunch, strict, routeArgs) {
  const send = value => {
    if (process.connected) process.send(value, () => {});
  };
  const attempt = { id: randomUUID(), process: processIdentity(process.pid), uncertain: false };
  let receipt, worker, exit, fd, poll;
  try {
    if (!attempt.process) throw Error('could not establish launcher process identity');
    const routeFile = path.join(taskDir, 'route.out');
    let savedRoute = null;
    if (!routeArgs.length) {
      try { savedRoute = readJson(routeFile); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw contractError('UNROUTED_LAUNCH', 'route.out is missing', repairLaunch({ taskDir, cwd: taskDir, name: path.basename(taskDir), owner: resolveOwner() }));
      }
    }
    const lintArgs = savedRoute?.launchContract?.routeArgs ?? routeArgs;
    const lintFlag = flag => lintArgs.includes(`--${flag}`);
    const lintValue = flag => {
      const index = lintArgs.indexOf(`--${flag}`);
      return index < 0 ? lintArgs.find(arg => arg.startsWith(`--${flag}=`))?.slice(flag.length + 3) : lintArgs[index + 1];
    };
    const needsDevice = lintFlag('needs-device');
    const deviceLease = lintFlag('device-lease');
    const warnings = lintBriefFile(taskDir, {
      category: needsDevice || deviceLease || savedRoute?.detachedLaunch?.device || lintValue('device') ? 'device' : savedRoute?.category ?? routeArgs[0],
      needsRes: lintFlag('needs-res'), needsDevice, deviceLease, cwd: lintValue('cwd'), taskDir,
      name: lintValue('name') ?? path.basename(taskDir), project: lintValue('project'), owner: lintValue('owner'),
    });
    for (const message of warnings) send({ kind: 'warn', message });
    if (strict && warnings.length) throw Error('brief lint failed (--strict-brief); correct brief.md and retry');
    if (routeArgs.length) {
      let stdout;
      try { ({ stdout } = await exec(process.execPath, [routeCli, ...routeArgs, '--json'],
        { maxBuffer: 4 * 1024 * 1024 })); }
      catch (error) {
        const diagnostic = error.stderr?.match(/(?:GIT_WRITE_SANDBOX_UNSUPPORTED|TASK_DIRECTORY_SANDBOX_UNSUPPORTED|BRIEF_ROUTE_MISMATCH|BRIEF_CONTRACT_CONFLICT|OUTPUT_ARTIFACT_COLLISION|REVIEW_[A-Z_]+):[^\n]*(?:\nFix:[^\n]*)?/);
        if (diagnostic) throw Error(diagnostic[0]);
        throw error;
      }
      replaceRegularFile(routeFile, stdout);
    }
    const route = savedRoute ?? readJson(routeFile);
    if (!route.executable || !route.detachedLaunch || typeof route.pick?.command !== 'string' || !route.pick.command.trim())
      throw Error('route.out has no executable launch; use a live route with --cwd, --task-dir and an owner');
    const { owner, taskDir: routedDir } = route.detachedLaunch;
    if (typeof routedDir !== 'string' || canonicalPath(routedDir) !== taskDir) throw Error('route.out belongs to a different task directory');
    if (!validWorkerIdentifier(owner)) throw Error('route.out has no routed owner');
    const contract = route.launchContract;
    const decision = readRecords(rulesLog()).find(row => row.kind === 'route' && row.routeId === route.routeId && row.launchContract);
    const fix = repairLaunch(contract ?? { taskDir, cwd: taskDir, name: path.basename(taskDir), owner });
    if (!contract || !decision) throw contractError('UNROUTED_LAUNCH', 'route.out requires a recorded executable launch contract; regenerate it', fix);
    if (commandHash(route.pick.command) !== decision.launchContract.commandHash
      || JSON.stringify(contract) !== JSON.stringify(decision.launchContract))
      throw contractError('ROUTE_LAUNCH_MISMATCH', 'route.out was edited after routing', fix);
    if (contract.taskDir !== taskDir || contract.owner !== owner || compareLaunch(contract.tuple, { ...route.pick, account: route.pick.account ?? 'claude' }))
      throw contractError('ROUTE_LAUNCH_MISMATCH', 'route.out tuple or scope differs from its recorded contract', fix);
    const { brief } = validateTaskContract({ ...contract, account: route.pick.account, vendor: route.pick.vendor, sandbox: route.pick.sandbox });
    assertBriefTuple(brief, contract.tuple, contract);
    assertArtifactContract({ taskDir, ...contract.artifacts, brief });
    attempt.owner = resolveOwner(owner);
    verifyWatch(attempt.owner);
    receipt = reserve(taskDir, relaunch, attempt);
    send({ kind: 'reserved', pid: process.pid });
    send({ kind: 'contract', message: `model=${route.pick.model} effort=${route.pick.effort} account=${route.pick.account ?? 'claude'} sandbox=${route.pick.sandbox ?? 'bypassPermissions'} writableRoots=${JSON.stringify(contract.writableRoots)}` });

    const script = path.join(taskDir, 'launch.sh');
    replaceRegularFile(script, `#!/bin/bash\n${route.pick.command}\n`);
    fd = openLog(path.join(taskDir, 'launch.log'));
    fs.writeSync(fd, `\n[launch] attempt=${attempt.id} pid=${process.pid}\n`);
    // Publish the possibility of a worker before forking it. A dead supervisor
    // with an unconfirmed result must never authorize an automatic duplicate.
    attempt.uncertain = true;
    publish(receipt, attempt);
    const env = { ...process.env, ORCHESTRATOR_OWNER: attempt.owner, ORCHESTRATOR_LAUNCH_ID: attempt.id };
    delete env.CLAUDE_CODE_TASK_ID;
    worker = spawn('/bin/bash', ['-c', route.pick.command], { stdio: ['ignore', fd, fd], env });
    exit = new Promise(resolve => worker.once('close', (code, signal) => resolve({ code, signal })));
    await new Promise((resolve, reject) => {
      worker.once('spawn', resolve);
      worker.once('error', reject);
    });
    send({ kind: 'started', pid: process.pid });
    const reportThread = () => {
      if (!process.connected) return;
      const thread = readEvents().find(row => attemptFor(row) === attempt.id && row.followerCommand !== 'exec'
        && validWorkerIdentifier(row.thread))?.thread;
      if (thread) {
        send({ kind: 'thread', pid: process.pid, thread });
        clearInterval(poll);
      }
    };
    const tryThread = () => { try { reportThread(); } catch {} };
    poll = setInterval(tryThread, 500);
    poll.unref();
    process.once('disconnect', () => clearInterval(poll));
    const result = await exit;
    tryThread();
    attempt.exit = result;
    const tracked = readEvents().some(row => attemptFor(row) === attempt.id && validWorkerIdentifier(row.thread));
    // A signal or an untracked stall can leave a provider turn running.
    attempt.uncertain = result.code === null || result.code === 4 && !tracked;
    publish(receipt, attempt);
    fs.writeSync(fd, `[launch] exit=${result.code ?? result.signal}\n`);
    if (result.code !== 0) send({ kind: 'failed', message: `worker exited ${result.code ?? result.signal}; see launch.log` });
    else send({ kind: 'finished' });
  } catch (error) {
    // execFile errors may embed the full route invocation or its output.
    const message = error.cmd ? `router exited ${error.code ?? 'unsuccessfully'}` : error.message;
    if (fd !== undefined) {
      try { fs.writeSync(fd, `[launch] ${message}\n`); } catch {}
    }
    send({ kind: 'failed', message });
  } finally {
    clearInterval(poll);
    if (fd !== undefined) fs.closeSync(fd);
    if (process.connected) process.disconnect();
  }
}

async function dispatch(rawDir, relaunch, strict, routeArgs = []) {
  const dir = fs.realpathSync.native(rawDir);
  if (!fs.statSync(dir).isDirectory()) throw Error('expected a task directory');
  const label = JSON.stringify(dir);
  const child = spawn('/usr/bin/nohup', [process.execPath, self, '--supervise', dir, String(relaunch), String(strict), ...routeArgs],
    { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  child.unref();
  return new Promise((resolve, reject) => {
    let pid, started = false;
    const done = error => {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      if (!pid) return done(Error('launcher did not confirm its reservation; inspect task state before retrying'));
      if (!started) console.log(`LAUNCH ${label} pid=${pid} status=pending`);
      done();
    }, waitMs);
    child.once('error', done);
    child.on('message', msg => {
      if (msg.kind === 'warn') console.error(`WARN ${label}/brief.md: ${msg.message}`);
      if (msg.kind === 'contract') console.log(`CONTRACT ${label} ${msg.message}`);
      if (msg.kind === 'reserved') pid = msg.pid;
      if (msg.kind === 'started') {
        started = true;
        console.log(`LAUNCH ${label} pid=${msg.pid} thread=pending`);
      }
      if (msg.kind === 'thread') {
        console.log(`THREAD ${label} pid=${msg.pid} thread=${msg.thread}`);
        done();
      }
      if (msg.kind === 'failed') done(Error(msg.message));
      if (msg.kind === 'finished') done();
    });
    child.once('disconnect', () => {
      if (!started) done(Error('launcher disconnected before starting the worker; inspect task state'));
      else done();
    });
  });
}

const args = process.argv.slice(2);
try {
  if (args[0] === '--supervise') {
    if (!process.send) throw Error('supervisor requires a launcher');
    await supervise(args[1], args[2] === 'true', args[3] === 'true', args.slice(4));
  } else if (!args.length || ['-h', '--help'].includes(args[0])) {
    console.log(usage);
    if (!args.length) process.exitCode = 2;
  } else {
    const flags = new Set();
    while (['--relaunch', '--strict-brief'].includes(args[0])) flags.add(args.shift());
    const relaunch = flags.has('--relaunch'), strict = flags.has('--strict-brief');
    if (args[0] === '--route') {
      const routeArgs = args.slice(1);
      const task = parseTaskSpec(routeArgs, taskContext());
      if (task.kind === 'table' || task.flags.dry || !task.flags['task-dir'] || !task.flags.cwd)
        throw Error('--route requires a live task route with --cwd and --task-dir');
      verifyWatch(resolveOwner(task.flags.owner));
      await dispatch(task.taskDir, relaunch, strict, routeArgs);
    } else {
      if (!args.length || args.some(arg => arg.startsWith('-'))) throw Error(usage);
      const results = await Promise.allSettled(args.map(dir => dispatch(dir, relaunch, strict)));
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          console.error(`launch ${JSON.stringify(args[index])}: ${result.reason.message}`);
          process.exitCode = 1;
        }
      });
    }
  }
} catch (error) {
  console.error(`launch: ${error.message}`);
  process.exitCode = 1;
}
