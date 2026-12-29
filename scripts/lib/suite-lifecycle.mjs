// The detached broker owns the runner pipes and children. A lost IPC channel
// requests cleanup, not a stdout EPIPE in the middle of lease return.
import fs from 'node:fs';
import path from 'node:path';
import { fork, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { isMain } from './is-main.mjs';

const script = fileURLToPath(import.meta.url);
const signals = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const cleanupMs = 240_000;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function suiteCancellation({ watchParent = false, independent = false } = {}) {
  const controller = new AbortController();
  const stop = (code, why) => controller.abort(Object.assign(Error(why), { exitCode: code }));
  const handlers = Object.entries(signals).map(([signal, code]) => [signal, () => stop(code, signal)]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  const disconnected = () => stop(143, 'landing gate owner disconnected');
  const parent = process.ppid;
  const watch = !independent && !watchParent && parent > 1 ? setInterval(() => {
    // Kernel reparenting proves our original parent disappeared; a PID
    // existence probe alone can miss this after reuse.
    if (process.ppid !== parent) stop(143, 'suite owner exited');
  }, 500).unref() : undefined;
  if (watchParent) {
    process.on('disconnect', disconnected);
    if (!process.connected) disconnected();
  }
  return { signal: controller.signal, stop, dispose() {
    clearInterval(watch);
    for (const [signal, handler] of handlers) process.off(signal, handler);
    if (watchParent) process.off('disconnect', disconnected);
  } };
}

export function suiteBroker(signal, directory) {
  let child, closed, next = 0;
  const requests = new Map();
  function open() {
    child = fork(script, [directory], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    // A manually disconnected IPC channel need not emit ChildProcess 'close'.
    // The detached broker has no stdio streams to drain; wait for its exit.
    closed = new Promise(resolve => {
      child.once('exit', () => resolve(true));
      child.once('error', () => resolve(false));
    });
    child.on('message', ({ id, result }) => { requests.get(id)?.resolve(result); requests.delete(id); });
    const failed = error => {
      for (const request of requests.values()) request.reject(error);
      requests.clear();
    };
    child.on('error', failed);
    child.once('exit', () => failed(Error(`suite cleanup broker exited; verify receipts in ${directory}`)));
  }
  const cancel = () => { if (child?.connected) child.send({ cancel: signal.reason.exitCode }, () => {}); };
  signal.addEventListener('abort', cancel);
  return {
    run(exe, args, options, spec = {}) {
      signal.throwIfAborted();
      if (!child) open();
      return new Promise((resolve, reject) => {
        const id = ++next;
        requests.set(id, { resolve, reject });
        child.send({ id, exe, args, options, spec }, error => {
          if (error) { requests.delete(id); reject(error); }
        });
      });
    },
    async close() {
      signal.removeEventListener('abort', cancel);
      if (!child) return;
      if (child.connected) child.disconnect();
      const settled = await bounded(closed, cleanupMs + 5000);
      if (!settled) child.unref();
      if (!settled || child.exitCode !== 0) {
        const file = path.join(directory, 'cleanup-status.json');
        let kept = [];
        try { kept = (readJson(file) ?? []).flatMap(row => row.kept ?? []); } catch { /* The path below still names the evidence. */ }
        throw Error([`suite cleanup UNVERIFIED; see ${file}`, ...kept].join('\n'));
      }
    },
  };
}

// A gate's IPC is tied to the landing process, not to a PID that can be reused.
// The gate's own detached broker remains responsible if the gate is killed.
export async function runLandingGate(file, args, options, signal, timeout = 4 * 60 * 60 * 1000) {
  signal.throwIfAborted();
  const child = fork(file, args, { ...options, env: { ...options.env, SUITE_LAND_GATE: '1' },
    execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let timedOut, fallback, guard;
  const stop = () => {
    if (child.connected) child.disconnect();
    // IPC is the primary path. Allow startup before the PID-only fallback.
    fallback ??= setTimeout(() => child.kill('SIGTERM'), 5000);
    guard ??= setTimeout(() => child.kill('SIGKILL'), cleanupMs + 15_000);
  };
  const timer = setTimeout(() => { timedOut = { code: 'ETIMEDOUT' }; stop(); }, timeout);
  signal.addEventListener('abort', stop);
  try {
    return await new Promise(resolve => {
      child.once('error', error => resolve({ status: null, error }));
      child.once('exit', (status, signal) => resolve({ status, signal, error: timedOut }));
    });
  } finally {
    clearTimeout(timer); clearTimeout(fallback); clearTimeout(guard);
    signal.removeEventListener('abort', stop);
  }
}

function start(exe, args, { cwd, env, maxBuffer = 1024 * 1024 } = {}, overflow = () => {}) {
  const child = spawn(exe, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: [], stderr: [] }, bytes = { stdout: 0, stderr: 0 };
  let error, exited = false;
  for (const name of Object.keys(output)) child[name].on('data', chunk => {
    bytes[name] += chunk.length;
    if (bytes[name] <= maxBuffer) output[name].push(chunk);
    else if (!error) { error = { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: `${name} exceeded capture limit` }; overflow(); }
  });
  const done = new Promise(resolve => {
    child.once('error', e => { error = { code: e.code, message: e.message }; });
    child.once('close', (status, signal) => {
      exited = true;
      resolve({ status, signal, error: error ?? null,
        stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() });
    });
  });
  return { done, pid: child.pid, get exited() { return exited; }, stop(signal = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  } };
}

async function bounded(promise, ms) {
  const timer = new AbortController();
  try { return await Promise.race([promise, sleep(ms, null, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function supervise(directory) {
  const active = new Set(), jobs = new Set(), receipts = [];
  let claim, stopped = 0, disconnected = false, failed = false;
  const stop = code => { stopped ||= code; for (const job of active) job.cancel(code); };
  // Ignore subsequent terminal signals once cancellation starts. The broker
  // has its own session, but also handles a signal explicitly sent to its PID.
  for (const [signal, code] of Object.entries(signals)) process.on(signal, () => stop(code));
  const report = (row, clean) => {
    receipts.push({ ...row, clean }); failed ||= !clean;
    const file = path.join(directory, 'cleanup-status.json');
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify(receipts, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(file + '.tmp', file);
    } catch { failed = true; }
  };
  async function command(exe, args, options, ms) {
    const child = start(exe, args, options);
    const result = await bounded(child.done, ms);
    if (result) return result;
    child.stop();
    if (!await bounded(child.done, 2000)) child.stop('SIGKILL');
    return { status: null, error: { code: 'ETIMEDOUT' } };
  }
  async function execute({ exe, args, options, spec }) {
    const { place, out, by, claimHolder, guarded } = spec;
    const handle = { cancel(code) { if (!cancelled) { cancelled = code; child.stop(); wake(); } } };
    let cancelled = 0, wake;
    const cancellation = new Promise(resolve => { wake = resolve; });
    const ownPid = String(process.pid);
    if (place || claimHolder) args[args.indexOf(place ? '--watch-pid' : '--pid') + 1] = ownPid;
    if (guarded) args[4] = ownPid; // suite-gate.py requires its actual parent
    if (claimHolder) claim = { exe, options, by: claimHolder };
    const child = start(exe, args, options, () => handle.cancel(74));
    const timer = options.timeout ? setTimeout(() => handle.cancel(124), options.timeout) : undefined;
    active.add(handle);
    try {
      let run = await Promise.race([child.done, cancellation]);
      if (cancelled && !run) {
        // Runner TERM is its owned stop path (the Mini2 controller collects a
        // terminal receipt here). Let it finish before recovering any holds.
        run = await bounded(child.done, place ? (place === 'mini2' ? 140_000 : 90_000) : 5000);
        if (!run && !place) { child.stop('SIGKILL'); run = await bounded(child.done, 2000); }
      }
      if (claimHolder) claim.lane = run?.stdout?.match(/^lane=([a-z][\w-]*)$/m)?.[1];
      if (claim && !run) claim.unconfirmed = true;
      if (place) {
        const summary = readJson(path.join(out, 'summary.json'));
        const runId = (place === 'devbox' ? readJson(path.join(out, 'run.json')) : readJson(path.join(out, 'intent.json')))?.runId;
        const retained = place === 'devbox' ? runId && (!Array.isArray(summary?.shards) || summary.shards.some(shard =>
          !Array.isArray(shard.attempts) || shard.attempts.some(a => a.cleanupUnconfirmed || a.returnError || (a.slot && !a.returned))))
          : summary?.clean === false;
        if (cancelled || retained || !run || run.signal || run.error) {
          let clean = false, kept;
          if (place === 'devbox' && uuid.test(runId ?? '')) {
            const result = await command(exe, [args[0], 'stop', '--out', out, '--run-id', runId], options, 120_000);
            const receipt = readJson(path.join(out, 'stop-result.json'));
            kept = result.stderr?.split('\n').filter(line => line.startsWith('KEPT LEASE: '));
            clean = result.status === 0 && receipt?.runId === runId && receipt.exit === 0 &&
              Array.isArray(receipt.results) && (receipt.results.length > 0 || receipt.nothingLaunched === true) &&
              receipt.results.every(row => row.clean === true) && Boolean(await bounded(child.done, 5000));
          } else if (place === 'mini2' && child.exited && child.pid && summary?.clean !== true) {
            const result = await command(exe, [args[0], 'reconcile', '--out', out, '--by', by, '--dead-pid', String(child.pid)], options, 90_000);
            clean = result.status === 0;
          } else clean = child.exited && (place === 'mini2' ? summary?.clean === true || !child.pid : !fs.existsSync(out));
          report({ place, out, runId, reason: cancelled || run?.signal || 'retained', ...(kept?.length ? { kept } : {}) }, clean);
          // If a runner is still doing its own cleanup, keep its pipes alive.
          // The caller's wait is bounded, but lost evidence isn't permission
          // to release its slot or tear down an active cleanup command.
        }
      }
      return { ...run, status: cancelled ? null : run?.status ?? null,
        error: cancelled ? { code: cancelled === 124 ? 'ETIMEDOUT' : 'ECANCELED', message: `suite command stopped (${cancelled})` } : run?.error };
    } finally { clearTimeout(timer); active.delete(handle); }
  }
  async function finish() {
    await Promise.allSettled([...jobs]);
    if (claim && !claim.unconfirmed) {
      const args = claim.lane ? ['return', claim.lane, '--by', claim.by, '--note', 'full suite finished']
        : ['return-build', '--by', claim.by, '--pid', String(process.pid)];
      const result = await command(claim.exe, args, claim.options, 30_000);
      report({ place: 'local', by: claim.by, lane: claim.lane }, result.status === 0);
    } else if (claim) report({ place: 'local', by: claim.by }, false);
    process.exitCode = failed ? 70 : 0;
  }
  process.on('message', message => {
    if (message.cancel) { stop(message.cancel); return; }
    if (disconnected) return;
    if (stopped) {
      process.send({ id: message.id, result: { status: null, error: { code: 'ECANCELED' } } }, () => {});
      return;
    }
    const job = execute(message).catch(error => {
      report({ place: message.spec.place, out: message.spec.out, error: error.code || 'cleanup-failed' }, false);
      return { status: null, error: { code: error.code, message: error.message } };
    }).then(result => { if (process.connected) process.send({ id: message.id, result }, () => {}); });
    jobs.add(job); job.finally(() => jobs.delete(job));
  });
  process.once('disconnect', () => {
    disconnected = true;
    if (jobs.size) stop(143);
    finish().catch(() => { process.exitCode = 70; });
  });
}

if (isMain(import.meta.url)) {
  const directory = process.argv[2];
  if (directory === '--help') console.log('usage: suite-lifecycle.mjs <cleanup-directory> (internal suite broker)');
  else await supervise(directory);
}
