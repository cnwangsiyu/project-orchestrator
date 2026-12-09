import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const gate = fileURLToPath(new URL('./suite-gate.py', import.meta.url));

function mainMiniGate() {
  if (process.platform !== 'darwin' || process.env.SUITE_REMOTE_CHILD || process.env.MINI2_TASK_HOME || process.env.KIT_SUITE_HELD) return null;
  const root = process.env.RES_DIR || process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared');
  try {
    const registry = fs.readFileSync(path.join(root, 'resources.tsv'), 'utf8');
    if (registry.split('\n').some(row => row.startsWith('heavy-build\tslot\t') && row.split(/\s+/).includes('dynamic-local'))) {
      return path.join(root, 'kit-suites');
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return null;
}

export function guardedSuiteCommand(exe, args, { name, timeout, direct = false }) {
  const state = mainMiniGate();
  if (!state) return { exe, args, timeout };
  return { exe: 'python3', args: ['-B', gate, state, direct ? 'direct' : 'managed', String(process.pid), name,
    String((timeout ?? 0) / 1000), exe, ...args], timeout: undefined };
}

export async function admitDirectSuite() {
  const entry = process.argv[1];
  if (!entry || !/[/\\]scripts[/\\]test[/\\](?:[^/\\]+-scenarios|pipeline-invariants)\.mjs$/.test(entry)) return;
  const command = guardedSuiteCommand(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
    name: path.basename(entry), direct: true,
  });
  if (command.exe === process.execPath) return;
  const child = spawn(command.exe, command.args, { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGHUP', 'SIGTERM']) process.once(sig, () => child.kill(sig));
  const exit = await new Promise(resolve => {
    child.once('error', error => { console.error(`kit suites: ${error.message}`); resolve(2); });
    child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 143)));
  });
  process.exit(exit);
}
