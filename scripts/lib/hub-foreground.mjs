import { sharedCliEnv } from './worker-launch.mjs';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { readHubState, writeHubState, writeHubLog } from './hub-state.mjs';
import { readLiveHubCode, writeHubRuntime } from './hub-revision.mjs';
import { lowPriorityProbeScheduler } from './trae-low-priority-probe.mjs';
import { traeQuota } from './state.mjs';
import { nodeCliCommand, nodeCliEnv } from './node-cli-env.mjs';
import { currentWorkerEntry, reconcileHubDispatch } from './hub-dispatch.mjs';
import { claimProbes, probeArgs } from './trae-health.mjs';
import { providerAllowed, readWorkerProviders } from './worker-providers.mjs';

const runFile = promisify(execFile);

export const hubListReachable = ({ script, account, env = process.env, timeoutMs = 6000 }) => {
  try {
    execFileSync(process.execPath, [script, ...(account ? ['--account', account] : []), 'list', '--limit', '1'],
      { timeout: timeoutMs, stdio: 'ignore', env });
    return true;
  } catch { return false; }
};

// launchd owns this long-lived parent and its foreground children, not a Claude session.
export const runHubForeground = async ({ account, profile, hub, script, entry = script, home, interval = 10000,
  configError = false, baseBackoffMs = 30000, maxFailures = 5, stableMs = 60000, probeTimeoutMs = 6000 }) => {
  if (!Number.isFinite(interval) || interval < 10) throw Error('invalid hub check interval');
  const name = account ?? 'main';
  const revision = readLiveHubCode(path.dirname(path.dirname(script)))?.revision ?? null;
  let startedAt = Date.now(), startedTick = process.hrtime.bigint().toString();
  const lowPriority = profile?.kind === 'trae' && profile.home && process.env.TRAE_PROBE !== '0' && process.env.TRAE_LOW_PRIORITY_PROBE !== '0'
    ? lowPriorityProbeScheduler({home:profile.home,hub,readQuota:async signal => {
      const {stdout} = await runFile(process.execPath,[script,'--account',name,'usage'],{timeout:12_000,signal});
      const payload = JSON.parse(stdout), quota = traeQuota(payload);
      const knownModels = {...Object.fromEntries(Object.keys(payload.modelQuotas ?? {}).map(id => [id.toLowerCase(),id])),...profile.modelIds};
      return quota && {sampledAt:quota.sampledAt,models:Object.entries(quota.daily).flatMap(([id,q]) =>
        knownModels[id] && q?.resetsAt > Date.now() && (q.depleted || q.remaining === 0 || q.limit > 0 && q.used >= q.limit)
          ? [{model:knownModels[id],resetsAt:q.resetsAt}] : [])};
    }}) : null;
  const log = (text, error = false) => writeHubLog(home, name, text + '\n', error);
  const children = new Set();
  let stopped = false, failed = false, failureReason = 'START_FAILED', hubChild = null, misses = 0;
  // A slow `list` under host load is not a dead hub (2026-11-14: one missed 6 s probe killed the owned app-server and
  // every running turn on it, 34 times in one evening on account b). The owned child's own exit is the failure signal;
  // for a hub this supervisor does not own, require the HTTP health endpoint to fail too, several times in a row.
  const hubHealth = String(hub ?? '').replace(/^ws/, 'http').replace(/\/$/, '') + '/healthz';
  const standbyMisses = 6;
  let wake;
  const pause = () => new Promise((resolve) => {
    const timer = setTimeout(resolve, interval);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  const launch = (bin, args, env = process.env) => {
    const child = spawn(nodeCliCommand(bin, env, home), args, { cwd: home, env: nodeCliEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    child.stdout.on('data', (part) => { try { writeHubLog(home, name, part); } catch { failed = true; failureReason = 'LOG_FAILED'; wake?.(); } });
    child.stderr.on('data', (part) => { try { writeHubLog(home, name, part, true); } catch { failed = true; failureReason = 'LOG_FAILED'; wake?.(); } });
    child.on('error', () => { failed = true; failureReason = 'CHILD_START_FAILED'; wake?.(); });
    child.on('exit', () => { children.delete(child); if (!stopped) { failed = true; failureReason = 'CHILD_EXIT'; } wake?.(); });
    return child;
  };
  const probe = () => hubListReachable({ script, account, timeoutMs: probeTimeoutMs });
  const health = async (url) => {
    try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
  };
  const signal = () => { stopped = true; wake?.(); void lowPriority?.stop(); };
  for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(event, signal);
  try {
    let state = readHubState(home, name);
    let announced = false;
    while (!stopped && (state?.mode === 'BLOCKED' || state?.retryAt > Date.now())) {
      if (!announced) { log(`hub ${state.mode}: ${name}; failures=${state.failures}; tell the global-rules owner; repair then clear ${name}.state.json and restart the reviewed agent`, true); announced = true; }
      await pause();
      state = readHubState(home, name);
      // Owner-started reachable hubs may recover a blocked supervisor without duplication.
      if (!configError && probe()) break;
    }
    if (stopped) return 0;
    if (configError) { failureReason = 'UNREGISTERED_ACCOUNT'; throw Error('account registration required'); }
    // Never duplicate a reachable hub. Remain alive in standby for an existing unmanaged one.
    const reachable = probe();
    const proxy = profile?.kind === 'ttadk' && profile.searchPort ? `http://127.0.0.1:${profile.searchPort}/__health` : null;
    if (proxy && !(await health(proxy))) {
      launch(process.execPath, [script.replace(/codex-worker\.mjs$/, 'ttadk-search-proxy.mjs'),
        '--port', String(profile.searchPort), '--upstream', profile.upstream ?? 'https://llmbox-global.byteintl.net',
        '--log', path.join(profile.home ?? process.env.CODEX_HOME ?? home, 'search-proxy.log')]);
      for (let i = 0; i < 20 && !stopped && !failed && !(await health(proxy)); i++) await new Promise((r) => setTimeout(r, 100));
      if (!(await health(proxy))) { failureReason = 'PROXY_UNREACHABLE'; throw Error('TTADK proxy unavailable; login problems must be reported BLOCKED'); }
    }
    if (stopped) return 0;
    if (failed) throw Error('owned child failed');
    if (!reachable) {
      const env = { ...process.env, ...sharedCliEnv };
      if (profile?.kind === 'trae') delete env.CODEX_HOME;
      startedAt = Date.now();
      startedTick = process.hrtime.bigint().toString();
      hubChild = launch(profile?.kind === 'trae' ? profile.bin ?? 'traex' : 'codex', ['app-server', '--listen', hub], env);
      log(`hub recovered: ${name}; tell the global-rules owner`, true);
      let ready = false;
      for (let i = 0; i < 30 && !stopped && !failed; i++) {
        if (probe()) { ready = true; break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!ready) { if (!failed) failureReason = 'HUB_UNREACHABLE'; throw Error('hub did not answer list'); }
    }
    const healthyAt = Date.now(), priorFailures = readHubState(home, name)?.failures ?? 0;
    let stable = false;
    writeHubRuntime(home, name, { pid: process.pid, childPid: hubChild?.pid ?? null, startedAt, startedTick, revision, hub, entry });
    let dispatchScript = script;
    const reconcile = () => {
      const current = currentWorkerEntry(script);
      if (current !== dispatchScript) {
        const receipt = reconcileHubDispatch(home, path.dirname(path.dirname(current)));
        dispatchScript = current;
        log(`hub dispatch reconciled: ${name}; revision=${receipt.revision}; app-server retained`);
      }
    };
    reconcile();
    const tickTrae = () => {
      if (profile?.kind !== 'trae' || !profile.home || process.env.TRAE_PROBE === '0') return;
      // Recovery and queue probes are model turns. A bad setting also stops them.
      try { if (!providerAllowed(readWorkerProviders(), profile.kind)) return; } catch { return; }
      const models = profile.models?.map(model => profile.modelIds?.[model] ?? model) ?? Object.values(profile.modelIds ?? {});
      for (const probe of claimProbes(profile.home, Date.now(), models, { planOnly: true }))
        void runFile(process.execPath, [dispatchScript, '--account', name, ...probeArgs(probe)], { timeout: 195000 }).catch(() => {});
      lowPriority?.tick();
    };
    writeHubState(home, name, { mode: 'HEALTHY', failures: priorFailures, t: healthyAt, retryAt: null, reason: 'NONE' });
    log(`launchd hub supervisor: ${name}${reachable ? ' (standby; reachable hub retained)' : ''}`);
    if (lowPriority) log(`TRAE low-priority probe scheduler enabled: ${path.join(profile.home,'low-priority-probes')}`);
    tickTrae();
    while (!stopped && !failed) {
      await pause();
      if (stopped || failed) break;
      try { reconcile(); } catch { log(`hub dispatch reconciliation unavailable: ${name}; running turns retained`, true); }
      if (proxy && !(await health(proxy))) { failureReason = 'PROXY_UNREACHABLE'; throw Error('TTADK proxy became unreachable'); }
      if (probe()) { misses = 0; tickTrae(); }
      else {
        misses++;
        const owned = hubChild && children.has(hubChild);
        if (misses === 1 || misses % 30 === 0) log(`hub probe slow: ${name}, miss ${misses}${owned ? '; owned hub process is alive, not restarting' : ''}`, true);
        if (!owned && !(await health(hubHealth)) && misses >= standbyMisses) { failureReason = 'HUB_UNREACHABLE'; throw Error('hub unreachable'); }
      }
      if (!stable && Date.now() - healthyAt >= stableMs) {
        stable = true;
        writeHubState(home, name, { mode: 'HEALTHY', failures: 0, t: Date.now(), retryAt: null, reason: 'NONE' });
      }
    }
    if (stopped) return 0;
    throw Error('owned child failed');
  } catch {
    if (stopped) return 0;
    let previous;
    try { previous = readHubState(home, name); } catch {}
    const failures = (previous?.failures ?? 0) + 1;
    const row = { mode: failures >= maxFailures ? 'BLOCKED' : 'BACKOFF', failures, t: Date.now(),
      retryAt: failures >= maxFailures ? null : Date.now() + Math.min(900000, baseBackoffMs * 2 ** (failures - 1)), reason: failureReason };
    writeHubState(home, name, row);
    log(`hub ${row.mode}: ${name}, ${row.reason}, failures=${failures}; tell the global-rules owner; nightly resource review reports this state`, true);
    return 1;
  } finally {
    stopped = true;
    await lowPriority?.stop();
    for (const child of children) child.kill('SIGTERM');
    if (children.size) await new Promise((r) => setTimeout(r, 200));
    const closed = [...children].map(child => new Promise(resolve => child.once('close', resolve)));
    for (const child of children) child.kill('SIGKILL');
    // Reap owned children before launchd restarts us. Merely sending SIGKILL
    // leaves a Linux child/zombie visible after the supervisor has exited.
    if (closed.length) {
      let timer;
      await Promise.race([Promise.all(closed), new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
      clearTimeout(timer);
    }
    for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(event, signal);
  }
};
