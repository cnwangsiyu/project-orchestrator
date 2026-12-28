#!/usr/bin/env node
import { nodeCliEnv } from './lib/node-cli-env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { sharedCliEnv, workerShellConfig } from './lib/worker-launch.mjs';
import { spawn } from 'node:child_process';
import { lifecycle, signalExit, resolveOwner, setEventObserver } from './lib/worker-events.mjs';
import { redactWorkerTurn, hubThreadIdle } from './lib/worker-redaction.mjs';
import { maskPasswordStyleValues } from './lib/nightly-audit.mjs';
import { canonicalPathOptions, canonicalLaunchArgv } from './lib/launch-paths.mjs';
import { requestBoardRefresh } from './lib/board-refresh.mjs';
import { projectForOwner } from './lib/task-board.mjs';
import { loadDigest, workerInstructions } from './lib/global-rules.mjs';
import { processIdentity } from './lib/process-identity.mjs';
import { assertMaskTarget } from './lib/masking-scope.mjs';
import { captureMaskAudit } from './lib/worker-mask-audit.mjs';
import { isModelNotFound, MODEL_NOT_FOUND, recordModelNotFound } from './lib/model-availability.mjs';
import { POLICY_BLOCK_RE } from './lib/policy-block.mjs';
import { parseRouteArgs, rerouteWorker, routeFlag } from './lib/worker-reroute.mjs';
import { registeredProviderRefusal } from './lib/personal-accounts.mjs';

const args = process.argv.slice(2), sep = args.indexOf('--'), opts = {};
for (let i = 0; i < (sep < 0 ? args.length : sep); i += 2) opts[args[i].replace(/^--/, '')] = args[i + 1];
canonicalPathOptions(opts);
for (const file of [opts.log, opts.out].filter(Boolean)) assertMaskTarget(file);
setEventObserver(requestBoardRefresh);
const refusal = opts.account && registeredProviderRefusal('one-shot run', opts.account);
if (refusal) { console.error(`run-tracked: ${refusal}`); process.exit(2); }
let tracker;
const trackerMetadata = { owner: opts.owner, name: opts.name ?? 'exec', account: opts.account ?? 'main', model: opts.model ?? null,
  effort: opts.effort ?? null, followerCommand: 'exec',
  project: opts.project ?? (process.env.ORCHESTRATOR_PROJECT || projectForOwner(resolveOwner(opts.owner))),
  task: opts.task ?? opts.name ?? 'exec', taskDir: opts['task-dir'] ? path.resolve(opts['task-dir']) : null,
  cwd: path.resolve(opts.cwd ?? process.cwd()),
  outFile: opts.out ? path.resolve(opts.out) : null, logFile: opts.log ? path.resolve(opts.log) : null };
const ensureTracker = (extra = {}) => tracker ??= lifecycle({ ...trackerMetadata, ...extra });
if (sep < 0 || !args[sep + 1]) { console.error('run-tracked: expected options -- command [args...]'); process.exit(2); }
const outStamp = () => { try { const s = fs.statSync(opts.out, { bigint: true }); return `${s.ino}:${s.mtimeNs}:${s.size}`; } catch { return null; } };
const beforeOut = outStamp();
const maskAudit = captureMaskAudit({ cwd: opts.cwd ?? process.cwd(), paths: [opts.log, opts.out],
  taskDirectory: opts['task-dir'] || (opts.log || opts.out ? path.dirname(opts.log || opts.out) : null) });
const finalIdleMinutes = (() => {
  const value = Number(process.env.CODEX_WORKER_FINAL_IDLE_MIN ?? 10);
  return Number.isFinite(value) && value >= 0 ? value : 10;
})();
let child, logFd, signalled = null, ending = false, watchdog, drainTimer, finalPoll, finalIdleTimer, stderrTail='', stdoutPending='', accepted=false;
let thread = opts.thread ?? null, turn = null;
let observedWork = false, missingModel = false, policyBlock = false;
const stdoutLine = line => {
  const previousThread = thread;
  const pair = line.match(/^thread=(\S+) turn=(\S+)/);
  if (pair) { thread = pair[1]; turn = pair[2]; accepted = true; }
  try {
    const row = JSON.parse(line);
    if (/^item\.(started|updated|completed)$/.test(row.type) && row.item?.type !== 'user_message') observedWork = true;
    if (['error', 'turn.failed'].includes(row.type)) {
      const diagnostic = JSON.stringify(row.error ?? row.message ?? '');
      missingModel ||= isModelNotFound(diagnostic);
      policyBlock ||= POLICY_BLOCK_RE.test(diagnostic);
    }
    if (/thread|turn/.test(row.type ?? row.method ?? '')) {
      thread ??= row.thread_id ?? row.threadId ?? row.params?.threadId ?? null;
      turn = row.turn_id ?? row.turnId ?? row.params?.turnId ?? row.params?.turn?.id ?? turn;
      if (thread || turn) accepted = true;
    }
  } catch {}
  if (thread && thread !== previousThread) tracker.update({ thread, turn });
  else tracker.set({ thread, turn });
};
const signalOwned = (signal) => {
  try { if (process.platform === 'win32') child?.kill(signal); else if (child?.pid) process.kill(-child.pid, signal); } catch {}
};
const finalOutputWritten = () => {
  let fd;
  try {
    if (!opts.out || outStamp() === beforeOut) return false;
    fd = fs.openSync(opts.out, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return false;
    const bytes = Buffer.alloc(512), count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return /^(?:\s*(?:\[[^\]]+\]\s*)?)(?:DONE|BLOCKED)\b/i.test(bytes.subarray(0, count).toString('utf8'));
  } catch { return false; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
};
const watchFinalOutput = () => {
  if (!opts.out || finalIdleMinutes === 0 && !finalOutputWritten()) return;
  finalPoll = setInterval(() => {
    if (ending || finalIdleTimer || !finalOutputWritten()) return;
    finalIdleTimer = setTimeout(() => {
      if (ending) return;
      console.error(`run-tracked: final message idle for ${finalIdleMinutes} min; ending follower`);
      tracker.result('finished', { finalLine: 'final message idle timeout' });
      finish(0);
    }, finalIdleMinutes * 60_000);
  }, 25);
};
const finish = async (code) => {
  if (ending) return;
  ensureTracker();
  ending = true;
  clearTimeout(watchdog);
  clearTimeout(drainTimer);
  clearTimeout(finalIdleTimer);
  clearInterval(finalPoll);
  signalOwned('SIGTERM');
  if (process.platform !== 'win32' && child?.pid) {
    const until = Date.now() + 500;
    for (;;) {
      try { process.kill(-child.pid, 0); } catch { break; }
      if (Date.now() >= until) { signalOwned('SIGKILL'); break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  if (logFd !== undefined) { fs.closeSync(logFd); logFd = undefined; }
  if (stdoutPending) stdoutLine(stdoutPending);
  stderrTail = maskPasswordStyleValues(stderrTail).text;
  let final = '';
  let outFd;
  try {
    if (outStamp() !== beforeOut) {
      outFd = fs.openSync(opts.out, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      if (fs.fstatSync(outFd).isFile()) {
        const buf = Buffer.alloc(4096), n = fs.readSync(outFd, buf, 0, buf.length, 0);
        final = buf.subarray(0, n).toString('utf8').trim();
      }
    }
  } catch {} finally { if (outFd !== undefined) fs.closeSync(outFd); }
  const startRejection = code !== 0 && !signalled && !observedWork && !final && opts.model
    && (missingModel || isModelNotFound(stderrTail)) && !policyBlock && !POLICY_BLOCK_RE.test(stderrTail);
  if(code===0&&opts.out&&outStamp()===beforeOut){code=1;console.error(`run-tracked: the command exited 0 but wrote nothing to ${opts.out}; treating as failed.${stderrTail.trim()?`\n${stderrTail.trim()}`:''}`);}
  const launchFailed=!accepted&&(code!==0||!!opts.out&&!final);
  if(launchFailed && !startRejection) {
    code=code||1;
    console.error(`run-tracked: launch failed before producing a thread/turn (exit ${code})${stderrTail.trim()?`\n${stderrTail.trim()}`:''}`);
  }
  try {
    let profiles = {};
    if (thread) try { profiles = JSON.parse(fs.readFileSync(process.env.CODEX_ACCOUNTS
      ?? path.join(os.homedir(), '.claude/orchestrator/_shared/codex-accounts.json'), 'utf8')); } catch {}
    const profile = profiles[opts.account ?? 'main'];
    await redactWorkerTurn({ home: opts.home ?? profile?.home ?? process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'),
      thread, log: opts.log ? path.resolve(opts.log) : null, out: opts.out ? path.resolve(opts.out) : null, tracker, maskAudit,
      checkIdle: () => hubThreadIdle(opts.hub ?? profile?.hub ?? process.env.CODEX_HUB ?? 'ws://127.0.0.1:47321', thread) });
  } catch {
    console.error('redaction warning: turn-end redaction could not complete');
  }
  if (startRejection) {
    const account = opts.account ?? 'main';
    try { recordModelNotFound({ account, model: opts.model, source: { name: opts.name, project: opts.project, thread, turn,
      routeId: opts['route-id'], role: opts.role } }); }
    catch { console.error('model-not-found: could not persist the cooldown or history'); }
    console.log(`model-not-found: ${opts.model}@${account} rejected before work`);
    try {
      const routeArgs = parseRouteArgs(opts['route-args']);
      let groupGone = true;
      if (process.platform !== 'win32' && child?.pid) {
        try { process.kill(-child.pid, 0); groupGone = false; } catch (error) { groupGone = error.code === 'ESRCH'; }
      }
      if (routeArgs && opts.prompt && groupGone) {
        code = await rerouteWorker({ args: routeArgs, depth: Number(routeFlag(routeArgs, 'auto-reroute-depth') ?? 0),
          from: { account, model: opts.model, effort: opts.effort, threadId: thread, turnId: turn, workStarted: false },
          reason: MODEL_NOT_FOUND, prompt: opts.prompt, opts: { ...opts, owner: tracker.sessionId ?? opts.owner },
          onHandoff: () => tracker.result('re-routed', { reason: MODEL_NOT_FOUND, mayRun: false }) });
      }
    } catch {
      console.error('model-not-found: automatic replacement could not be launched');
      code = 7;
    }
    if (code !== 0) tracker.result('needs-user', { reason: MODEL_NOT_FOUND, mayRun: false });
    process.exit(code);
  }
  final = maskPasswordStyleValues(final).text;
  tracker.result(launchFailed?'failed':/^(?:\S+\s+)?(?:BLOCKED|QUESTION)\b/.test(final) ? 'needs-user' : code === 0 ? 'finished' : 'failed',
    { finalLine: final.split('\n').find((line) => line.trim()) ?? '' });
  if (signalled) tracker.result('follower-ended', { signal: signalled, mayRun: false });
  process.exit(code);
};
try {
  if (opts.log) {
    assertMaskTarget(opts.log);
    fs.mkdirSync(path.dirname(path.resolve(opts.log)), { recursive: true });
    logFd = fs.openSync(opts.log, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
  }
  // A private process group is cleanup ownership, not a daemon: no unref, and the wrapper stays attached.
  const command = args[sep + 1], commandArgs = args.slice(sep + 2);
  const cliPaths = /^(codex|traex|traecli)$/.test(path.basename(command))
    || /codex-worker\.mjs$/.test(commandArgs[0] ?? '');
  let env = { ...process.env, ...sharedCliEnv, CODEX_WORKER_TASK_DIR: maskAudit.taskDirectory ?? '' };
  let rulesVersion = null;
  if (opts['inject-rules'] === 'on') {
    const digest = loadDigest();
    rulesVersion = digest.version;
    env = { ...env, ORCHESTRATOR_WORKER_PATH_CONFIG: `shell_environment_policy.set.PATH=${JSON.stringify(sharedCliEnv.PATH)}`,
      ORCHESTRATOR_WORKER_LOGIN_CONFIG: workerShellConfig().allow_login_shell === false ? 'allow_login_shell=false' : '',
      ORCHESTRATOR_WORKER_RULES_CONFIG: `developer_instructions=${JSON.stringify(workerInstructions(digest))}` };
  }
  // A fast child can report readiness before the parent reads its PID identity.
  const active = ensureTracker(rulesVersion ? { rulesVersion } : {});
  child = spawn(command, cliPaths ? canonicalLaunchArgv(commandArgs, opts.cwd) : commandArgs, { cwd: opts.cwd, detached: process.platform !== 'win32',
    env: nodeCliEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data',chunk=>{
    if(logFd!==undefined) fs.writeSync(logFd,chunk); else process.stdout.write(chunk);
    stdoutPending=(stdoutPending+chunk.toString()).slice(-65536);
    const lines=stdoutPending.split('\n');stdoutPending=lines.pop();
    for(const line of lines) stdoutLine(line);
  });
  child.stderr.on('data',chunk=>{stderrTail=(stderrTail+chunk.toString()).slice(-4096);if(logFd!==undefined)fs.writeSync(logFd,chunk);else process.stderr.write(chunk);});
  watchFinalOutput();
  child.once('exit',(code,signal)=>{signalOwned('SIGTERM');drainTimer=setTimeout(()=>finish(code??signalExit(signal)),1000);});
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
    signalled = signal;
    signalOwned(signal);
    watchdog ??= setTimeout(() => finish(signalExit(signal)), 2000);
  });
  // Probe the child identity only after the signal handlers exist: the probe blocks, and a signal
  // delivered meanwhile must reach the handlers (masking and lifecycle), not the default action.
  if (child.pid) active.update({ childPid: child.pid, childIdentity: processIdentity(child.pid),
    childPgid: process.platform === 'win32' ? null : child.pid });
  child.on('error', (error) => { console.error(`run-tracked: ${error.message}`); finish(1); });
  child.on('close', (code, signal) => finish(code ?? signalExit(signal)));
} catch (error) { ensureTracker(); console.error(`run-tracked: ${error.message}`); finish(1); }
