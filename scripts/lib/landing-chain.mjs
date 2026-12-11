import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { acquireLock, readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { processIdentity, processIdentityActive, sameProcessIdentity } from './process-identity.mjs';
import { landingFailure } from './landing-notices.mjs';
import { suiteCancellation } from './suite-lifecycle.mjs';

const read = file => JSON.parse(readRegularFile(file));
export const landingChainFile = (shared, request) => path.join(shared, 'kit-landings', 'chains',
  createHash('sha256').update(JSON.stringify(request)).digest('hex') + '.json');

// The launcher follows a durable owner, without an IPC/parent lifetime link.
// A terminal state is never implicitly retried; a dead owner is retained for
// inspection because it may already have published or left transport cleanup.
export async function followLandingChain(file, request, script, { cancel = false, retry = false, signal, notices = [] } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const release = acquireLock(file, { ownerPid: true });
  if (!release) throw Error(`landing launch lock busy: ${file}`);
  let replay;
  try {
    if (fs.existsSync(file)) {
      const previous = read(file);
      if (JSON.stringify(previous.request) !== JSON.stringify(request)) throw Error('landing chain request does not match');
      if (previous.status === 'orphaned') throw Error(previous.error);
      if (['done', 'failed'].includes(previous.status)) {
        if (retry && !cancel) {
          const archive = file.slice(0, -5) + `.attempt-${randomUUID()}`;
          fs.renameSync(file, archive + '.json');
          const log = file.slice(0, -5) + '.log';
          if (fs.existsSync(log)) fs.renameSync(log, archive + '.log');
          console.log(`CHAIN RETRY previous receipt: ${archive}.json`);
        } else replay = previous;
      }
    }
    if (!fs.existsSync(file)) {
      if (cancel) throw Error('no landing chain to cancel');
      const attempt = randomUUID();
      replaceRegularFile(file, JSON.stringify({ version: 1, attempt, status: 'starting', request, notices, retry, createdAt: Date.now() }) + '\n', { exclusive: true });
      const log = file.slice(0, -5) + '.log';
      const fd = fs.openSync(log, 'ax', 0o600);
      try {
        const watch = spawn(process.execPath, [script, '--chain-watch', file, attempt],
          { cwd: request.tree, detached: true, stdio: ['ignore', fd, fd], env: process.env });
        await new Promise((resolve, reject) => { watch.once('spawn', resolve); watch.once('error', reject); });
        watch.unref();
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
  if (replay) {
    console.log(`CHAIN REPLAY ${replay.status} from ${new Date(replay.finishedAt ?? replay.createdAt).toISOString()}; no new gate ran; pass --retry to start a fresh gate`);
    if (replay.status === 'failed') throw Object.assign(Error(replay.error), { exitCode: replay.exitCode });
    return replay.revision;
  }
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
    if (state.status === 'failed' || state.status === 'orphaned') throw Object.assign(Error(state.error), { exitCode: state.exitCode });
    if (state.status === 'running' && !processIdentityActive(state.owner)) {
      // The owner can publish its terminal receipt after our read and exit
      // before the identity probe finishes. Confirm against the latest receipt.
      if (['done', 'failed'].includes(read(file).status)) continue;
      throw Error(`landing owner exited without a terminal receipt; inspect ${file}; do not relaunch over unfinished work`);
    }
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
    const revision = await execute(state.request, signal, { retry: Boolean(state.retry) });
    replaceRegularFile(file, JSON.stringify({ ...state, status: 'done', revision, finishedAt: Date.now() }) + '\n');
  } catch (error) {
    const failure = signal.aborted ? signal.reason : error;
    replaceRegularFile(file, JSON.stringify({ ...state, status: 'failed', error: failure.message,
      revision: error.published ?? null, noticed: Boolean(error.noticed), exitCode: failure.exitCode ?? 1, finishedAt: Date.now() }) + '\n');
    throw failure;
  } finally { dispose(); }
}

// A separate watcher survives both an interrupted follower and a hard-killed
// owner. An orphan is not an automatic retry: main or leases may have changed.
export async function watchLandingChain(file, attempt, { pause = 500 } = {}) {
  for (;;) {
    const state = read(file);
    if (state.attempt !== attempt || state.status === 'done' || state.status === 'orphaned') return;
    if (state.status === 'failed') {
      if (!state.noticed && state.notices?.length) landingFailure(state.request.shared, state.notices,
        { receipt: file, published: state.revision });
      return;
    }
    const gone = state.status === 'running' && !processIdentityActive(state.owner);
    const neverStarted = state.status === 'starting' && Date.now() - state.createdAt > 30_000;
    const latest = gone || neverStarted ? read(file) : null;
    if (latest?.attempt === attempt && latest.status === state.status) {
      const error = `landing owner exited without a terminal receipt; inspect ${file}; do not relaunch over unfinished work`;
      const noticed = !state.notices?.length || landingFailure(state.request.shared, state.notices, { receipt: file, killed: true });
      replaceRegularFile(file, JSON.stringify({ ...state, status: 'orphaned', error, noticed, finishedAt: Date.now() }) + '\n');
      return;
    }
    await sleep(pause);
  }
}
