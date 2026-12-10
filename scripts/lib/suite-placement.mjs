import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkAllowlist, sourceTreeRows } from './mini2-source.mjs';
import { squashSnapshotCommit } from '../devbox-run.mjs';
import { suitePlacements } from './suite-registry.mjs';

// This suite exercises sandbox-exec, TCP/DNS isolation and nested Darwin sandboxes.
export const suiteTarget = name => suitePlacements[name]?.place ?? 'devbox';

export const MAX_SUITE_WORKERS = 48;

// Duration history currently measures wall time, not CPU time. Reserve at least
// one core per worker; res place checks live spare cores and available memory
// for the whole reservation. Never infer capacity from a host's hardware size.
export function devboxSuitePlan(count, openHosts) {
  const desired = Math.max(1, Math.min(MAX_SUITE_WORKERS, count));
  const reason = `live res CPU/memory/disk admission; 1 core per suite (CPU history unavailable); worker cap=${desired}`;
  if (desired === 1) return { shards: 1, parallel: 1, reason };
  let best = null;
  for (let cores = desired; cores >= 1; cores--) {
    const open = openHosts(cores);
    if (open === null) break; // Leave admission/queueing to the runner.
    const shards = Math.min(open, Math.floor(desired / cores));
    const workers = shards * cores;
    if (shards > 0 && (!best || best.workers < workers || best.workers === workers && best.shards > shards)) {
      best = { shards, parallel: cores, workers };
    }
    if (best?.workers === desired) break;
  }
  return best ? { shards: best.shards, parallel: best.parallel, reason }
    : { shards: 1, parallel: 1, reason: 'no live admitted width; queue a guarded one-core reservation' };
}

export function openSuiteHosts(res, cores, memGiB = '0.000000001') {
  const r = spawnSync(res, ['place', '--pin', 'devbox', '--need', 'node', '--profile', 'medium',
    '--cores', String(cores), '--mem-gib', String(memGiB), '--disk-gib', '2',
    '--project', 'project-orchestrator', '--json'], { encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) return null;
  try {
    const candidates = JSON.parse(r.stdout).candidates;
    const capacity = spawnSync(res, ['pool-capacity', 'devbox-cn', '--cores', String(cores),
      '--mem-gib', String(memGiB), '--disk-gib', '2'], { encoding: 'utf8', timeout: 15000 });
    let slots = {};
    if (capacity.status === 0) {
      try { slots = JSON.parse(capacity.stdout); } catch { /* Fall back to one admitted slot per host. */ }
    }
    return admittedSuiteSlots(candidates, slots);
  } catch { return null; }
}

// Count simultaneous reservations, not just distinct hosts. This lets a
// 36-core host and a 12-core host supply four 12-worker shards without ignoring
// memory, disk, existing claims or the host's maximum number of live claims.
export function admittedSuiteSlots(candidates, capacity = {}) {
  const machines = new Set(candidates.filter(row => row.eligible && row.reason === 'open' &&
    Number.isFinite(row.spareCores) && row.spareCores >= 0 && row.machine?.startsWith('devbox:')).map(row => row.machine));
  if (!capacity || typeof capacity !== 'object' || Array.isArray(capacity)) capacity = {};
  return [...machines].reduce((sum, machine) => {
    const host = machine.slice('devbox:'.length);
    if (!Object.hasOwn(capacity, host)) return sum + 1; // Legacy rows still have res place admission.
    const row = capacity[host];
    return sum + (row?.gate === 'headroom' && Number.isInteger(row.claims) && row.claims >= 0 ? row.claims : 0);
  }, 0);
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
