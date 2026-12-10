import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';

// Admission owns these pins, not the follower PID. A disconnected follower can
// leave a live provider turn. Only confirmation of that exact terminal turn
// permits removal; unknown outcomes deliberately retain the source tree.
export function pinKitTurn(script, threadId) {
  const match = /^(.*\/\.[^/]+-releases)\/trees\/([a-f0-9]{40}(?:[a-f0-9]{24})?)\/scripts\/codex-worker\.mjs$/.exec(script ?? '');
  if (!match) return null;
  const [, store, revision] = match, directory = path.join(store, 'turns');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${randomUUID()}.json`);
  const row = { revision, script, threadId, pid: process.pid, startedAt: Date.now() };
  replaceRegularFile(file, JSON.stringify(row), { exclusive: true });
  return {
    acknowledge(turnId) { replaceRegularFile(file, JSON.stringify({ ...row, turnId })); },
    clear() { fs.rmSync(file, { force: true }); },
    file,
  };
}

export function releaseHasTurns(store, revision) {
  const directory = path.join(store, 'turns');
  let names;
  try { names = fs.readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw Error('unrecognized release turn pin');
    const row = JSON.parse(readRegularFile(path.join(directory, name)));
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(row.revision) || typeof row.threadId !== 'string') throw Error('invalid release turn pin');
    if (row.revision === revision) return true;
  }
  return false;
}

export function settleKitTurn(script, threadId, turnId) {
  const match = /^(.*\/\.[^/]+-releases)\/trees\/[a-f0-9]{40}(?:[a-f0-9]{24})?\//.exec(script ?? '');
  if (!match) return;
  const directory = path.join(match[1], 'turns');
  let names;
  try { names = fs.readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const name of names) {
    if (!/^[a-f0-9-]{36}\.json$/.test(name)) throw Error('unrecognized release turn pin');
    const file = path.join(directory, name), row = JSON.parse(readRegularFile(file));
    if (row.threadId === threadId && row.turnId === turnId) fs.rmSync(file, { force: true });
  }
}
