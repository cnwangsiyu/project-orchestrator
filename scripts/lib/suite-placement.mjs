import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkAllowlist, sourceTreeRows } from './mini2-source.mjs';
import { squashSnapshotCommit } from '../devbox-run.mjs';
import { suitePlacements } from './suite-registry.mjs';

// This suite exercises sandbox-exec, TCP/DNS isolation and nested Darwin sandboxes.
export const suiteTarget = name => suitePlacements[name]?.place ?? 'devbox';

// Pack the desired workers on one admitted host if possible. A second host
// is useful only when smaller reservations buy more concurrent workers.
export function devboxSuitePlan(count, openHosts) {
  const desired = Math.max(1, Math.min(6, count));
  if (desired === 1) return { shards: 1, parallel: 1 };
  let best = null;
  for (let cores = desired; cores >= 1; cores--) {
    const open = openHosts(cores);
    if (open === null) break; // Leave admission/queueing to the runner.
    if (open > 0 && (!best || best.workers < cores || best.workers === cores && best.shards > 1)) {
      best = { shards: 1, parallel: cores, workers: cores };
    }
    if (open >= 2 && cores * 2 <= desired && (!best || best.workers < cores * 2)) {
      best = { shards: 2, parallel: cores, workers: cores * 2 };
    }
    if (best?.workers === desired && (best.shards === 1 || cores < desired)) break;
  }
  return best ? { shards: best.shards, parallel: best.parallel } : { shards: 1, parallel: desired };
}

export function openSuiteHosts(res, cores) {
  const r = spawnSync(res, ['place', '--pin', 'devbox', '--need', 'node', '--profile', 'medium',
    '--cores', String(cores), '--mem-gib', String(2 * cores), '--disk-gib', '2',
    '--project', 'project-orchestrator', '--json'], { encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) return null;
  try {
    return new Set(JSON.parse(r.stdout).candidates.filter(row => row.eligible && row.reason === 'open' && row.machine?.startsWith('devbox:')).map(row => row.machine)).size;
  } catch { return null; }
}

export function suiteParallelism(requested, location, env=process.env) {
  if (location !== 'mini2') return requested;
  if (!/^[1-9]\d*$/.test(env.MINI2_JOBS ?? '')) throw Error('mini2 suite requires admitted MINI2_JOBS');
  return Math.min(requested,Number(env.MINI2_JOBS));
}

export async function mini2SuiteSource(root, head, directory) {
  const run = (exe, args, options = {}) => {
    const result = spawnSync(exe, args, { cwd: root, maxBuffer: 32 * 2 ** 20, ...options });
    if (result.error || result.status !== 0) throw Error(`mini2 suite source preparation failed: ${exe} ${args[0]}`);
    return result.stdout;
  };
  // The unrelated devbox fixture embeds synthetic private-key blocks. Do not
  // weaken mini2's content gate or send that fixture to its unencrypted disk.
  const excluded = ['scripts/test/devbox-run-scenarios.mjs'];
  const rows = sourceTreeRows(run('git', ['ls-tree', '-rz', '--full-tree', head]).toString())
    .filter(row => !excluded.includes(row.name));
  const allowed = rows.map(row => row.name);
  checkAllowlist(allowed, rows, []);
  fs.mkdirSync(directory);
  const repo = path.join(directory, 'source'), archive = path.join(directory, 'source.tar');
  fs.mkdirSync(repo);
  fs.writeFileSync(archive, run('git', ['archive', '--format=tar', head, '--', '.',
    ...excluded.map(name => ':(exclude)' + name)]), { mode: 0o600 });
  run('tar', ['-xf', archive, '-C', repo]);
  const git = args => run('git', ['-C', repo, ...args]);
  git(['init', '--quiet']);
  git(['add', '--all']);
  const tree = git(['write-tree']).toString().trim();
  const ref = await squashSnapshotCommit(path.join(repo, '.git'), head, tree, undefined, 'suite-projection');
  git(['update-ref', 'HEAD', ref]);
  const allowlist = path.join(directory, 'allowlist.json');
  fs.writeFileSync(allowlist, JSON.stringify(allowed) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(directory, 'projection.json'), JSON.stringify({ sourceHead: head, ref, excluded, files: allowed.length }) + '\n');
  // mini2-run still validates the exact list, contents, links and finished bundle,
  // and sends only a parentless snapshot, never machine-only state or history.
  return { repo, ref, allowlist };
}
