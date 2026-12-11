import fs from 'node:fs';
import path from 'node:path';
import { publicKitPath } from './is-main.mjs';
import { readLiveHubCode, recordHubSwitch, readHubRuntime, writeHubRuntime, hubDirectory } from './hub-revision.mjs';
import { processAlive } from './process-identity.mjs';
import { spawn } from 'node:child_process';

export function currentWorkerEntry(script) {
  const publicEntry = publicKitPath(script);
  if (publicEntry === script) return script; // Task checkouts never redirect to live.
  return fs.realpathSync(publicEntry);
}

export async function enterCurrentWorker(script, args, execArgv = process.execArgv) {
  const current = currentWorkerEntry(script);
  if (current === script) return current;
  if (!process.connected && typeof process.execve === 'function') process.execve(process.execPath, [process.execPath, ...execArgv, current, ...args], process.env);
  // execve closes the queue handoff's IPC descriptor. Retain a relay parent
  // for staged successors so commit/abort messages still reach the new code.
  const child = spawn(process.execPath, [...execArgv, current, ...args], { stdio: ['inherit', 'inherit', 'inherit', ...(process.connected ? ['ipc'] : [])] });
  process.on('message', message => { if (child.connected) child.send(message); });
  child.on('message', message => { if (process.connected) process.send(message); });
  process.on('disconnect', () => { if (child.connected) child.disconnect(); });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { if (child.exitCode === null) child.kill(signal); });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve(code ?? ({ SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[signal] ?? 1)));
  });
  process.exit(code);
  return current;
}

// The app-server is a provider CLI, not kit code. It stays alive while kit
// followers dispatch with the new revision. Keep supervisor and dispatch
// revisions separate so status never pretends to have replaced loaded modules.
export function reconcileHubDispatch(home, root) {
  const live = readLiveHubCode(root);
  if (!live) throw Error('live checkout revision unknown');
  const script = fs.realpathSync(path.join(root, 'scripts/codex-worker.mjs'));
  recordHubSwitch(home, root);
  const directory = hubDirectory(home);
  const reconciled = [];
  for (const name of fs.readdirSync(directory)) {
    if (!/^[a-zA-Z0-9_-]+\.runtime\.json$/.test(name)) continue;
    const account = name.slice(0, -'.runtime.json'.length);
    const row = readHubRuntime(home, account);
    if (!row || !processAlive(row.pid) || publicKitPath(row.entry) !== publicKitPath(script)) continue;
    // This is a dispatch receipt, never a restart or a signal to the supervisor.
    writeHubRuntime(home, account, { ...row, dispatchRevision: live.revision, dispatchScript: script });
    reconciled.push(account);
  }
  return { revision: live.revision, script, accounts: reconciled };
}
