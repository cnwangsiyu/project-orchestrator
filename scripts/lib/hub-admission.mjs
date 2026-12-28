import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hubDirectory } from './hub-revision.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './shared-file.mjs';
import { processAlive } from './process-identity.mjs';
import { pinKitTurn, settleKitTurn } from './kit-turn-pins.mjs';

// Use the local port, not the account alias. Unmanaged/non-local endpoints cannot be reloaded.
function admissionDir(home, hub) {
  const url = new URL(hub);
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
  return path.join(hubDirectory(home), `admission-${url.port || '80'}`);
}

function readActiveDrain(dir, now = Date.now()) {
  try {
    const row = JSON.parse(readRegularFile(path.join(dir, 'drain.json')));
    if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !Number.isSafeInteger(row.expiresAt)
      || row.expiresAt < 0 || row.expiresAt > 8.64e15) throw Error('invalid hub drain metadata');
    // If the owner dies during launchctl, keep the fence for the rest of its restart budget.
    return now < row.expiresAt || processAlive(row.pid) ? { expiresAt: row.expiresAt } : null;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export function readHubDrain(home, hub, now) {
  const dir = admissionDir(home, hub);
  return dir ? readActiveDrain(dir, now) : null;
}

export function hubDrainActive(home, hub) {
  return Boolean(readHubDrain(home, hub));
}

export function tryHubDrain(home, hub, budgetMs) {
  const location = admissionDir(home, hub);
  if (!location) throw Error('not a managed local WebSocket endpoint');
  fs.mkdirSync(location, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync.native(location), file = path.join(dir, 'drain.json');
  try {
    replaceRegularFile(file, JSON.stringify({ pid: process.pid, expiresAt: Date.now() + budgetMs }), { exclusive: true });
  } catch (error) {
    if (error.code !== 'EEXIST' && !fs.existsSync(file)) throw error;
    if (readActiveDrain(dir)) return null;
    // Never race a second reloader to reclaim a stale flag. Starts can resume
    // when its dead owner's budget expires; the owner can then clear the flag.
    throw Error('abandoned drain flag; owner must verify launchd and clear it before another reload');
  }
  return () => fs.unlinkSync(file);
}

export const terminalHubTurn = status => ['completed', 'failed', 'interrupted', 'cancelled'].includes(status);
const remove = file => fs.rmSync(file, { force: true });

export function readHubStarts(home, hub, startedTick) {
  const dir = admissionDir(home, hub);
  if (!dir) throw Error('not a managed local WebSocket endpoint');
  let names;
  try { names = fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  // Receipts predating the owned app-server could not submit on this generation's socket.
  return names.flatMap(name => {
    if (!/^start-\d+-[\da-f-]+\.json$/.test(name)) return [];
    const file = path.join(dir, name);
    try {
      const row = JSON.parse(readRegularFile(file));
      if (typeof row.tick !== 'string' || !/^\d+$/.test(row.tick) || typeof row.threadId !== 'string') throw Error('invalid hub turn receipt');
      return BigInt(row.tick) >= BigInt(startedTick) ? [{ ...row, clear: () => {
        if (row.turnId) settleKitTurn(row.script, row.threadId, row.turnId);
        remove(file);
      } }] : [];
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
}

export function cappedHubTurnCount(home, hub, runtime) {
  if (runtime?.hub !== hub || !runtime.childPid || !processAlive(runtime.pid) || !processAlive(runtime.childPid))
    throw Error('ModelHub requires an owned, supervised app-server');
  return readHubStarts(home, hub, runtime.startedTick).length;
}

export async function admitHubTurn(home, hub, threadId, submit, remember, script, capacity) {
  const location = admissionDir(home, hub);
  if (!location) return submit();
  fs.mkdirSync(location, { recursive: true, mode: 0o700 });
  const dir = fs.realpathSync.native(location);
  const receipt = path.join(dir, `start-${process.pid}-${randomUUID()}.json`);
  // Publish before checking the flag. Either the start sees the flag, or the reloader
  // sees the receipt. Keep it through terminal confirmation, even after the start ack.
  const row = { tick: process.hrtime.bigint().toString(), threadId, script };
  const publish = () => replaceRegularFile(receipt, JSON.stringify(row), { exclusive: true });
  if (capacity) {
    withLock(path.join(dir, 'turn-capacity'), () => {
      if (!Number.isSafeInteger(capacity.maxTurns) || capacity.maxTurns <= 0
        || cappedHubTurnCount(home, hub, capacity.runtime()) >= capacity.maxTurns)
        throw Error('ModelHub has no free turn slots; reroute or retry after a turn finishes');
      publish();
    }, { ownerPid: true });
  } else publish();
  let pin;
  let submitted = false;
  const clear = () => { pin?.clear(); remove(receipt); };
  try {
    pin = pinKitTurn(script, threadId);
    if (readActiveDrain(dir)) throw Object.assign(Error('hub is draining for a code reload; retry the turn once the hub is healthy'), { code: 'HUB_DRAINING' });
    submitted = true;
    const result = await submit();
    const turnId = result?.turn?.id ?? result?.turnId;
    if (typeof turnId === 'string' && turnId) {
      pin?.acknowledge(turnId);
      replaceRegularFile(receipt, JSON.stringify({ ...row, turnId }));
      remember(turnId, clear);
    }
    return result;
  } catch (error) {
    // A dropped connection (or crashed launcher) does not prove the start was rejected.
    if (!submitted || error.code === 'HUB_DRAINING' || error.rpcError) clear();
    throw error;
  }
}
