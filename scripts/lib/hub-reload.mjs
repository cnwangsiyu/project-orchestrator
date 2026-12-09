import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readHubStarts, terminalHubTurn, tryHubDrain } from './hub-admission.mjs';
import { hubDirectory, hubAccountId, readHubRuntime, readLiveHubCode, recordHubSwitch } from './hub-revision.mjs';
import { openHubProbeSession, writeHubLog } from './hub-state.mjs';
import { processAlive } from './process-identity.mjs';

const run = promisify(execFile);
const checkMs = 10_000, healthMs = 45_000, pollMs = 15_000;
const usage = 'hub-reload needs --account NAME or --all [--max-wait 4h] [--background]';
const sameHub = (a, b) => a && b && a.pid === b.pid && a.childPid === b.childPid && a.startedTick === b.startedTick;
const describe = row => `pid=${row?.pid ?? 'UNKNOWN'} child=${row?.childPid ?? 'UNKNOWN'} revision=${row?.revision ?? 'UNKNOWN'}`;

export async function hubActivity({ home, hub, runtime, timeoutMs, connect = openHubProbeSession }) {
  const receipts = readHubStarts(home, hub, runtime.startedTick);
  if (receipts.some(row => !row.turnId)) return 'turn start awaiting acknowledgement or unconfirmed';
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.floor(deadline - performance.now());
  const session = await connect(hub, () => {}, { timeoutMs, remaining });
  const call = (method, params) => {
    if (remaining() <= 0) throw Error('activity census timed out');
    return session.call(method, params, remaining());
  };
  try {
    // Loaded threads include turns not tracked by a kit follower. A history list or
    // an empty local worker registry cannot prove the hub itself is idle.
    const cursors = new Set();
    let cursor;
    do {
      const page = await call('thread/loaded/list', { cursor, limit: 50 });
      if (!Array.isArray(page?.data) || page.data.some(id => typeof id !== 'string' || !id)) throw Error('invalid loaded thread census');
      for (let i = 0; i < page.data.length; i += 8) {
        const group = page.data.slice(i, i + 8);
        const rows = await Promise.all(group.map(threadId => call('thread/read', { threadId, includeTurns: false })));
        if (rows.some((row, i) => row?.thread?.id !== group[i])) throw Error('loaded thread identity unconfirmed');
        if (rows.some(row => row.thread.status?.type === 'active')) return 'running or queued turns';
        if (rows.some(row => row.thread.status?.type !== 'idle')) throw Error('loaded thread status unconfirmed');
      }
      cursor = page.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) throw Error('invalid loaded thread cursor');
      cursors.add(cursor);
    } while (cursor != null);
    // An accepted start can precede the runtime's active status. Only a terminal
    // readback of that exact turn can settle a receipt left by a disconnected follower.
    for (const row of receipts) {
      const reply = await call('thread/read', { threadId: row.threadId, includeTurns: true });
      if (reply?.thread?.id !== row.threadId || !reply.thread.turns?.some(turn => turn.id === row.turnId && terminalHubTurn(turn.status)))
        return 'acknowledged turn not confirmed terminal';
      row.clear();
    }
    return null;
  } finally { session.close(); }
}

// The platform adapter is separate so fixture runs can never signal a live hub.
function launchdAdapter(account, script) {
  const label = `gui/${process.getuid()}/dev.project-orchestrator.hub.${hubAccountId(account)}`;
  const launchctl = (args, timeout) => run('/bin/launchctl', args, { encoding: 'utf8', timeout });
  return {
    async service(timeout) {
      try {
        const { stdout } = await launchctl(['print', label], timeout);
        const match = /^\s*pid = (\d+)\s*$/m.exec(stdout);
        return { pid: match ? Number(match[1]) : null };
      } catch (error) {
        if (error.code === 113 || /could not find service/i.test(error.stderr ?? '')) return null;
        throw Error('launchctl could not verify the loaded service');
      }
    },
    async kickstart(timeout) {
      try { await launchctl(['kickstart', '-k', label], timeout); }
      catch { throw Error('launchctl kickstart failed or timed out; do not retry without checking the hub'); }
    },
    async healthy(timeout) {
      try { await run(process.execPath, [script, '--account', account, 'list', '--limit', '1'], { timeout }); return true; }
      catch { return false; }
    },
  };
}

export async function reloadHub({ home, account, hub, script, entry = script, maxWaitMs, optional = false, log,
  platform = launchdAdapter(account, script), live = () => readLiveHubCode(path.dirname(path.dirname(entry))),
  read = () => readHubRuntime(home, account), activity = hubActivity, pause = sleep, now = () => performance.now(), alive = processAlive }) {
  const deadline = now() + maxWaitMs;
  const left = () => Math.max(0, Math.ceil(deadline - now()));
  const inspect = async () => {
    const service = await platform.service(Math.max(1, Math.min(3000, left())));
    if (!service) {
      if (optional) return null;
      throw Error('launchd hub is not loaded');
    }
    const row = read();
    if (!service.pid || !row || row.pid !== service.pid || !row.revision)
      throw Error('loaded revision/admission support is unknown; owner must bootstrap at an idle maintenance window');
    if (row.entry !== entry || row.hub !== hub) throw Error('hub was launched from a different checkout or endpoint; run from the installed live entry');
    if (!row.childPid || !alive(row.childPid)) throw Error('supervisor does not own a live app-server; refusing restart');
    return row;
  };
  let pending;
  const waiting = reason => {
    if (reason !== pending) log(`waiting: ${reason}`);
    pending = reason;
  };
  const observe = async runtime => {
    try { return await activity({ home, hub, runtime, timeoutMs: Math.min(checkMs, left()) }); }
    catch { return 'hub activity unconfirmed'; }
  };
  while (left() > 0) {
    const old = await inspect(), desired = live();
    if (!old) { log('skipped: launchd hub not loaded'); return; }
    if (!desired?.revision) throw Error('live checkout revision unknown; refusing restart');
    if (old.revision === desired.revision) { log(`unchanged: ${describe(old)}`); return; }
    let busy = await observe(old);
    if (!busy && left() > 0) {
      // Do not block new turns for the entire drain wait. Fence only the last
      // recheck and restart, and re-open admission if a turn won the race.
      const release = tryHubDrain(home, hub, checkMs + healthMs + 10_000);
      if (!release) busy = 'another reload owns admission';
      else try {
        const current = await inspect();
        if (!sameHub(old, current)) busy = 'supervisor changed during the drain';
        else busy = await observe(current);
        if (!busy && left() > 0) {
          const next = live();
          if (next?.revision !== desired.revision) { waiting('live checkout changed during the drain'); continue; }
          const preKick = await inspect();
          if (!sameHub(old, preKick)) { waiting('supervisor changed before kickstart'); continue; }
          if (left() <= 0) break;
          log(`restarting: old ${describe(old)} target=${desired.revision}`);
          let kickError;
          try { await platform.kickstart(Math.max(1, Math.min(8000, left()))); }
          catch (error) { kickError = error; } // Delivery may have occurred; keep the fence through health verification.
          const end = now() + healthMs;
          let replacement = null;
          do {
            const row = read();
            if (row && row.pid !== old.pid) replacement = row;
            if (replacement?.childPid && replacement.childPid !== old.childPid && replacement.revision === desired.revision
              && replacement.hub === hub && replacement.entry === entry && alive(replacement.childPid)
              && await platform.healthy(Math.max(1, Math.min(6000, Math.ceil(end - now()))))) {
              const service = await platform.service(Math.max(1, Math.min(3000, Math.ceil(end - now())))).catch(() => null);
              if (service?.pid === replacement.pid && sameHub(replacement, read())) {
                log(`reloaded: old ${describe(old)}; new ${describe(replacement)}`);
                return;
              }
            }
            if (end > now()) await pause(Math.min(1000, end - now()));
          } while (now() < end);
          throw Error(`${kickError ? `${kickError.message}; ` : ''}health failed after kickstart (list --limit 1 and expected owned revision not confirmed): old ${describe(old)}; new ${describe(replacement)}`);
        }
      } finally { release(); }
    }
    if (busy) waiting(busy);
    if (left() > 0) await pause(Math.min(pollMs, left()));
  }
  throw Error(`drain deadline exceeded${pending ? ` (${pending})` : ''}; hub not restarted`);
}

export async function runHubReload(args, { script, entry = script, profiles = () => ({}), home = os.homedir() }) {
  let account, all = false, background = false, maxWait = '4h';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--account' && account === undefined) account = hubAccountId(args[++i]);
    else if (arg === '--all' && !all) all = true;
    else if (arg === '--background' && !background) background = true;
    else if (arg === '--max-wait') maxWait = args[++i];
    else throw Error(usage);
  }
  const duration = /^(\d+)(s|m|h)$/.exec(maxWait);
  const maxWaitMs = duration && Number(duration[1]) * ({ s: 1000, m: 60_000, h: 3600_000 }[duration[2]]);
  if (all === Boolean(account) || !maxWaitMs || maxWaitMs > 4 * 3600_000) throw Error(usage);
  if (process.platform !== 'darwin') throw Error('hub-reload requires macOS launchd');
  if (background) {
    recordHubSwitch(home, path.dirname(path.dirname(entry)));
    const worker = spawn(process.execPath, [script, 'hub-reload', ...args.filter(arg => arg !== '--background')],
      { cwd: home, detached: true, stdio: 'ignore' });
    await once(worker, 'spawn'); worker.unref();
    console.log(`scheduled hub reload (pid=${worker.pid}); logs: ${hubDirectory(home)}/*.reload.log`);
    return 0;
  }
  const registered = profiles();
  const names = all ? [...new Set(['main', ...Object.keys(registered)])] : [account];
  const results = await Promise.all(names.map(async name => {
    const log = (text, error = false) => {
      const line = `hub-reload ${name}: ${text}`;
      (error ? console.error : console.log)(line);
      writeHubLog(home, name, `${new Date().toISOString()} ${line}\n`, false, undefined, true);
    };
    try {
      const hub = registered[name]?.hub ?? (name === 'main' ? 'ws://127.0.0.1:47321' : null);
      if (!hub) throw Error('account not registered');
      await reloadHub({ home, account: name, hub, script, entry, maxWaitMs, optional: all, log });
      return true;
    } catch (error) { log(error.message, true); return false; }
  }));
  return results.every(Boolean) ? 0 : 1;
}
