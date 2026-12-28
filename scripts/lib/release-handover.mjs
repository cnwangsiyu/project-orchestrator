// A Stop hook can wait for a day with the kit release that was live when it started. When another release goes live,
// replace the process with that release's hook. exec keeps the PID, stderr and parent, so the harness sees one process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const STARTED_AT = 'KIT_HOOK_STARTED_AT';
const RETRY_MS = 2000, MAX_RETRY_MS = 30_000, LOAD_TIMEOUT_MS = 10_000;

// The first process fixes the generation: a wake request made before a handover still supersedes this listener.
export function hookStartedAt(now = Date.now()) {
  const at = Number(process.env[STARTED_AT]);
  delete process.env[STARTED_AT];
  return at > 0 && at <= now ? at : now;
}

// With no input a hook only loads its modules and exits 0. This holds for every release, including older ones.
const loads = file => spawnSync(process.execPath, [...process.execArgv, file],
  { input: '', stdio: ['pipe', 'ignore', 'ignore'], timeout: LOAD_TIMEOUT_MS, killSignal: 'SIGKILL' }).status === 0;

// The harness closed stdin after the payload. Put the same payload on descriptor 0 for the next process.
function restoreInput(raw) {
  const file = path.join(os.tmpdir(), `kit-hook-input-${randomUUID()}`);
  try {
    fs.writeFileSync(file, raw, { flag: 'wx', mode: 0o600 });
    try { fs.closeSync(0); } catch { /* Already closed. */ }
    const fd = fs.openSync(file, 'r'); // The lowest free descriptor.
    if (fd !== 0) { fs.closeSync(fd); throw Error('descriptor 0 is in use'); }
  } finally { fs.rmSync(file, { force: true }); }
}

export function releaseHandover(moduleURL, { raw, startedAt }) {
  const loaded = fileURLToPath(moduleURL), entry = path.resolve(process.argv[1]);
  let failed, retryAt = 0, delay = 0;
  return {
    // 'current': go on. 'held': the live release is missing or does not load; stay silent and ask again. 'ready': replace().
    state() {
      if (!process.execve) return 'current';
      let live = null;
      try { live = fs.realpathSync(entry); } catch { /* A switch is in progress. */ }
      if (live === loaded) return 'current';
      if (!live) return 'held';
      if (live !== failed) { failed = live; retryAt = 0; delay = RETRY_MS; }
      if (Date.now() < retryAt) return 'held';
      try { if (loads(live)) { restoreInput(raw); return 'ready'; } } catch { /* Retry below. */ }
      retryAt = Date.now() + delay;
      delay = Math.min(delay * 2, MAX_RETRY_MS);
      return 'held';
    },
    // Release every lock first. The next process takes them as any new Stop hook does.
    replace() {
      process.execve(process.execPath, [process.execPath, ...process.execArgv, entry], { ...process.env, [STARTED_AT]: String(startedAt) });
    },
  };
}
