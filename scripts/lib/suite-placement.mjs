import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkAllowlist, sourceTreeRows } from './mini2-source.mjs';
import { squashSnapshotCommit } from '../devbox-run.mjs';
import { suitePlacements } from './suite-registry.mjs';

// This suite exercises sandbox-exec, TCP/DNS isolation and nested Darwin sandboxes.
export const suiteTarget = name => suitePlacements[name]?.place ?? 'devbox';

export const MAX_SUITE_WORKERS = 48;
// The longest native suite takes a fifth of the whole native batch, so more
// workers would only take mini2 cores from other tasks.
export const MAX_MINI2_WORKERS = 5;

export function suiteCpuReason(cpu) {
  if (!cpu?.measured) return '1 core per suite (CPU history unavailable)';
  return `measured suite CPU (${cpu.measured}/${cpu.total}${cpu.measured < cpu.total ? '; 1 core per unmeasured suite' : ''})`;
}

export function suiteWidthLimit(count, limits = {}) {
  return Math.max(1, Math.min(MAX_SUITE_WORKERS, count,
    limits.parallel ? (limits.shards ?? 1) * limits.parallel : MAX_SUITE_WORKERS));
}

// Workers and reserved cores are different quantities. Check live headroom
// against the CPU and memory estimate for each proposed shard width.
// openHosts returns a slot count, or { slots, detail } / { failure }.
export function devboxSuitePlan(count, openHosts, cpu, limits = {}) {
  const desired = suiteWidthLimit(count, limits);
  const maxShards = limits.shards ?? (limits.parallel ? 1 : desired);
  const maxParallel = Math.min(desired, limits.parallel ??
    (limits.shards ? Math.max(1, Math.floor(desired / limits.shards)) : desired));
  const probes = new Map();
  const probe = parallel => {
    if (!probes.has(parallel)) {
      const open = openHosts(cpu?.cores(parallel) ?? parallel, parallel);
      probes.set(parallel, Number.isInteger(open) ? { slots: open } : open ?? { failure: 'no answer' });
    }
    return probes.get(parallel);
  };
  // One worker is the cheapest request. If it cannot be admitted, no width can.
  const one = probe(1);
  if (one.failure) return { shards: 1, parallel: 1, probeFailed: one.failure,
    reason: `capacity probe failed (${one.failure}); capacity unknown; queue a guarded one-worker reservation; ${suiteCpuReason(cpu)}` };
  if (!one.slots) return { shards: 1, parallel: 1,
    reason: `no live admitted width${one.detail ? ` (${one.detail})` : ''}; queue a guarded one-worker reservation; ${suiteCpuReason(cpu)}` };
  // Costs only grow with the worker count, so bisect for the widest slot
  // instead of asking res about every width above it.
  let low = 1, high = maxParallel;
  for (let middle = high; low < high; middle = Math.ceil((low + high) / 2)) {
    const open = probe(middle);
    // Keep the widest confirmed slot. The runner plans again after this wave.
    if (open.failure) return { shards: 1, parallel: low, probeFailed: open.failure,
      reason: `capacity probe failed (${open.failure}); using the widest confirmed slot; ${suiteCpuReason(cpu)}` };
    if (open.slots) low = middle;
    else high = middle - 1;
  }
  let best = null, failure;
  for (let parallel = low; parallel >= 1; parallel--) {
    const open = probe(parallel);
    if (open.failure) { failure = open.failure; break; } // low was admitted, so best is set
    const shards = Math.min(open.slots, maxShards, Math.floor(desired / parallel));
    const workers = shards * parallel;
    if (shards > 0 && (!best || best.workers < workers || best.workers === workers && best.shards > shards)) {
      best = { shards, parallel, workers };
    }
    if (best?.workers === desired) break;
  }
  const detail = probe(best.parallel).detail;
  return { shards: best.shards, parallel: best.parallel,
    reason: `live res CPU/memory/disk admission${detail ? ` (${detail})` : ''}; ${suiteCpuReason(cpu)}; worker cap=${desired}` +
      (failure ? `; a narrower layout was not checked: capacity probe failed (${failure})` : '') };
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A res query can fail or time out under load. Retry briefly within one budget,
// then name the failure so that it is never read as "no capacity".
function queryRes(res, args, parse, { attempts = 3, timeoutMs = 15000, pauseMs = 1000, budgetMs = 30000 } = {}) {
  const deadline = performance.now() + budgetMs;
  for (let attempt = 1; ; attempt++) {
    const r = spawnSync(res, args, { encoding: 'utf8',
      timeout: Math.max(1, Math.ceil(Math.min(timeoutMs, deadline - performance.now()))) });
    let failure = r.error?.code === 'ETIMEDOUT' ? 'timed out' : r.error?.code ?? `exit ${r.status ?? r.signal}`;
    if (r.status === 0) {
      try { return { value: parse(r.stdout) }; } catch { failure = 'invalid answer'; }
    }
    if (attempt >= attempts || performance.now() + pauseMs >= deadline)
      return { failure: `res ${args[0]}: ${failure} after ${attempt} attempt(s)` };
    pause(pauseMs);
  }
}

export function openSuiteHosts(res, cores, memGiB = '0.000000001', retry) {
  // The cross-pool placement CLI accepts at least 0.25 cores/GiB. The devbox
  // capacity check and lease still use the actual (possibly smaller) weight.
  const placed = queryRes(res, ['place', '--pin', 'devbox', '--need', 'node', '--profile', 'medium',
    '--cores', String(Math.max(0.25, cores)), '--mem-gib', String(Math.max(0.25, Number(memGiB))), '--disk-gib', '2',
    '--project', 'project-orchestrator', '--json'], text => {
    const { candidates } = JSON.parse(text);
    if (!Array.isArray(candidates)) throw Error('missing candidates');
    return candidates;
  }, retry);
  if (placed.failure) return { failure: placed.failure };
  const capacity = queryRes(res, ['pool-capacity', 'devbox-cn', '--cores', Math.max(0.000001, cores).toFixed(6),
    '--mem-gib', String(memGiB), '--disk-gib', '2'], text => {
    // An older controller has no JSON answer: use one admitted slot per host.
    try { return JSON.parse(text); } catch { return {}; }
  }, retry);
  const slots = admittedSuiteSlots(placed.value, capacity.value);
  if (capacity.failure) return slots ? { slots, detail: `${capacity.failure}; counted one slot per open host` } : { failure: capacity.failure };
  const devboxes = placed.value.filter(row => row.machine?.startsWith('devbox:'));
  const gates = [...new Set(devboxes.map(row => row.reason === 'open' ? capacity.value?.[row.machine.slice(7)]?.gate : row.reason))]
    .filter(gate => gate && gate !== 'headroom');
  return { slots, ...(gates.length ? { detail: `host gates: ${gates.join(', ')}` } : {}) };
}

// Mini2 runs one batch in one lease. Ask its controller about the exact cost,
// including FIFO, for each proposed worker count.
export function openMini2Slot(res, cores, memGiB, retry) {
  const placed = queryRes(res, ['place', '--pin', 'mini2', '--need', 'cmake-native', '--profile', 'light',
    '--cores', String(cores), '--mem-gib', String(Math.max(0.25, Number(memGiB))), '--disk-gib', '2',
    '--project', 'project-orchestrator', '--json'], text => {
    const row = JSON.parse(text).candidates.find(row => row.machine === 'mini2');
    if (!row) throw Error('missing mini2');
    return row;
  }, retry);
  if (placed.failure) return { failure: placed.failure };
  return placed.value.reason === 'open' ? { slots: 1 } : { slots: 0, detail: `mini2 gate: ${placed.value.reason}` };
}

// Count simultaneous reservations, not just distinct hosts. This lets a
// 36-core host and a 12-core host supply four 12-worker shards without ignoring
// memory, disk, existing claims or the host's maximum number of live claims.
export function admittedSuiteSlots(candidates, capacity = {}) {
  if (!capacity || typeof capacity !== 'object' || Array.isArray(capacity)) capacity = {};
  // Hardware facts expire after an hour without a devbox run, and the runner
  // renews them before it claims. Expired facts alone say nothing about load,
  // so take the live headroom answer; without one, count nothing.
  const usable = row => row.eligible && row.reason === 'open' ||
    row.reason === 'facts-stale' && Object.hasOwn(capacity, row.machine.slice('devbox:'.length));
  const machines = new Set(candidates.filter(row => row.machine?.startsWith('devbox:') && usable(row) &&
    Number.isFinite(row.spareCores) && row.spareCores >= 0).map(row => row.machine));
  return [...machines].reduce((sum, machine) => {
    const host = machine.slice('devbox:'.length);
    if (!Object.hasOwn(capacity, host)) return sum + 1; // Legacy rows still have res place admission.
    const row = capacity[host];
    return sum + (row?.gate === 'headroom' && Number.isInteger(row.claims) && row.claims >= 0 ? row.claims : 0);
  }, 0);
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
