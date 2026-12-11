import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { completionLeases } from './worker-completion.mjs';
import { processAlive } from './process-identity.mjs';
import { readRegistry, readHold, confirmDeadSlot, runnerRes } from '../devbox-run.mjs';
import { redactLogFile } from './log-redaction.mjs';

const execute = promisify(execFile);
const digest = text => createHash('sha256').update(text).digest('hex');

async function restoreDeviceBaseline(res, lease, shared, run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-terminal-device-'));
  const snapshot = path.join(directory, 'snapshot.json'), receipt = path.join(directory, 'restore-receipt.json');
  const context = ['--by', lease.holder, '--project', lease.project, '--task', lease.task];
  let step = 0;
  try {
    for (const args of [
      ['device', 'safe-state', lease.id, ...context, '--snapshot', snapshot],
      ['device', 'safe-state', lease.id, ...context, '--restore', snapshot, '--receipt', receipt],
    ]) {
      const log = path.join(directory, `step-${++step}.log`);
      let result, failure;
      try { result = await run(res, args, { env: { ...process.env, RES_DIR: shared }, timeout: 30_000, maxBuffer: 1024 * 1024 }); }
      catch (error) { result = error; failure = true; }
      fs.writeFileSync(log, `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
      redactLogFile(log, { force: true });
      if (failure) return { status: 'UNVERIFIED', directory, step };
    }
    // Return the named receipt for owner verification. Its own radio/readback
    // fields carry missing evidence; a zero CLI exit alone never means restored.
    return { status: 'see restore receipt', directory, receipt };
  } catch { return { status: 'UNVERIFIED', directory, step }; }
}

// A terminal model turn is insufficient evidence that its local/remote tools
// have stopped. Return only an exact dead holder, using the normal res return
// path (including its device transport/netroute checks), never --force.
export async function cleanupTerminalLeases(metadata, { confirmed, toolsRunning = false,
  read = completionLeases, alive = processAlive, run = execute, confirm = confirmDeadSlot,
  registry = readRegistry, holdRead = readHold, restoreDevice = restoreDeviceBaseline, hostname = os.hostname(), res = runnerRes() } = {}) {
  if (!confirmed || toolsRunning) return { returned: [], retained: [], complete: false };
  const shared = metadata.shared ?? process.env.RES_DIR ?? process.env.RULES_SHARED
    ?? path.join(os.homedir(), '.claude/orchestrator/_shared');
  const initial = read({ ...metadata, shared });
  const returned = [], retained = [];
  for (const lease of initial.held) {
    if (!['device', 'remote'].includes(lease.kind)) continue;
    if (!lease.pid || lease.host !== hostname || alive(lease.pid)) {
      retained.push({ id: lease.id, reason: 'holder still active or unverified' }); continue;
    }
    try {
      const file = path.join(shared, 'locks', lease.id + '.d', 'info');
      const before = fs.readFileSync(file, 'utf8');
      const current = read({ ...metadata, shared }).held.find(row => row.id === lease.id);
      if (!current || current.pid !== lease.pid || current.holder !== lease.holder || current.startMs !== lease.startMs) throw Error('lease instance changed');
      if (lease.kind === 'remote') {
        const row = [...registry(shared, 'devbox-cn'), ...registry(shared, 'devbox-cn-light')].find(row => row.slot === lease.id);
        if (!row || holdRead(row)?.text !== before || !(await confirm(row, undefined, undefined, { minAge: 0 }))) throw Error('remote work not confirmed gone');
      }
      if (alive(lease.pid)) throw Error('holder identity no longer dead');
      const baseline = lease.kind === 'device' ? await restoreDevice(res, lease, shared, run) : { status: 'remote processes confirmed gone' };
      await run(res, ['return', lease.id, '--by', lease.holder, '--expect-hold', digest(before),
        '--note', 'confirmed terminal turn; exact dead holder; remote cleanup checked where applicable'],
      { env: { ...process.env, RES_DIR: shared }, timeout: 30_000, maxBuffer: 1024 * 1024 });
      const after = read({ ...metadata, shared });
      if (!after.complete || after.held.some(row => row.id === lease.id && row.pid === lease.pid && row.holder === lease.holder && row.startMs === lease.startMs)) throw Error('return readback unavailable');
      returned.push({ id: lease.id, state: 'returned', baseline });
    } catch (error) { retained.push({ id: lease.id, reason: error.cmd ? 'guarded return failed' : error.message }); }
  }
  return { returned, retained, complete: initial.complete && retained.length === 0 };
}
