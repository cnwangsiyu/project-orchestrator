import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLock, readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { processIdentity, processIdentityActive, sameProcessIdentity } from './process-identity.mjs';
import { suiteCancellation } from './suite-lifecycle.mjs';

const read = file => JSON.parse(readRegularFile(file));
export const landingChainFile = (shared, request) => path.join(shared, 'kit-landings', 'chains',
  createHash('sha256').update(JSON.stringify(request)).digest('hex') + '.json');

// The launcher follows a durable owner, without an IPC/parent lifetime link.
// A terminal state is never implicitly retried; a dead owner is retained for
// inspection because it may already have published or left transport cleanup.
export async function followLandingChain(file, request, script, { cancel = false, signal } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const release = acquireLock(file, { ownerPid: true });
  if (!release) throw Error(`landing launch lock busy: ${file}`);
  try {
    if (!fs.existsSync(file)) {
      if (cancel) throw Error('no landing chain to cancel');
      replaceRegularFile(file, JSON.stringify({ version: 1, status: 'starting', request, createdAt: Date.now() }) + '\n', { exclusive: true });
      const log = file.slice(0, -5) + '.log';
      const fd = fs.openSync(log, 'ax', 0o600);
      try {
        const child = spawn(process.execPath, [script, '--chain-owner', file],
          { cwd: request.tree, detached: true, stdio: ['ignore', fd, fd], env: process.env });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        const identity = processIdentity(child.pid);
        child.unref();
        if (!identity) throw Error('landing owner identity unavailable; inspect chain before retrying');
        // The owner waits for the launcher to publish its verified identity.
        replaceRegularFile(file, JSON.stringify({ ...read(file), status: 'running', owner: identity }) + '\n');
      } finally { fs.closeSync(fd); }
    }
    const state = read(file);
    if (JSON.stringify(state.request) !== JSON.stringify(request)) throw Error('landing chain request does not match');
    if (cancel && state.status === 'running') {
      if (!sameProcessIdentity(state.owner)) throw Error('landing owner identity cannot be confirmed for cancellation');
      process.kill(state.owner.pid, 'SIGTERM');
    }
  } finally { release(); }
  console.log(`CHAIN ${cancel ? 'CANCEL' : 'FOLLOW'} ${file}`);
  const log = file.slice(0, -5) + '.log';
  let offset = 0;
  const printLog = () => {
    if (!fs.existsSync(log)) return;
    const fd = fs.openSync(log, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      while (offset < size) {
        const buffer = Buffer.alloc(Math.min(64 * 1024, size - offset));
        const count = fs.readSync(fd, buffer, 0, buffer.length, offset);
        if (!count) break;
        offset += count; process.stdout.write(buffer.subarray(0, count));
      }
    } finally { fs.closeSync(fd); }
  };
  for (;;) {
    signal?.throwIfAborted();
    const state = read(file);
    printLog();
    if (state.status === 'done') return state.revision;
    if (state.status === 'failed') throw Object.assign(Error(state.error), { exitCode: state.exitCode });
    if (state.status === 'running' && !processIdentityActive(state.owner))
      throw Error(`landing owner exited without a terminal receipt; inspect ${file}; do not relaunch over unfinished work`);
    if (state.status === 'starting' && Date.now() - state.createdAt > 30_000)
      throw Error(`landing owner did not start; inspect ${file}`);
    await sleep(200, undefined, { signal });
  }
}

export async function ownLandingChain(file, execute) {
  const until = Date.now() + 30_000;
  let state;
  do {
    state = read(file);
    if (state.status === 'running') break;
    if (Date.now() > until || state.status !== 'starting') throw Error('landing owner was not admitted');
    await sleep(25);
  } while (true);
  if (state.owner.pid !== process.pid || !sameProcessIdentity(state.owner)) throw Error('landing owner identity mismatch');
  // Detached owners watch explicit signals, never their launcher's parent PID.
  const { signal, dispose } = suiteCancellation({ independent: true });
  try {
    const revision = await execute(state.request, signal);
    replaceRegularFile(file, JSON.stringify({ ...state, status: 'done', revision, finishedAt: Date.now() }) + '\n');
  } catch (error) {
    const failure = signal.aborted ? signal.reason : error;
    replaceRegularFile(file, JSON.stringify({ ...state, status: 'failed', error: failure.message,
      revision: error.published ?? null, exitCode: failure.exitCode ?? 1, finishedAt: Date.now() }) + '\n');
    throw failure;
  } finally { dispose(); }
}
