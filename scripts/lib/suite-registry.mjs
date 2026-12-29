import fs from 'node:fs';
import path from 'node:path';
import { selectChangedSuites } from './suite-selection.mjs';
import { suiteNodeArgs } from './suite-direct-hint.mjs';

const sorted = (dir, include) => fs.readdirSync(dir).filter(include).sort();

// These fixtures exercise Darwin-only device tooling even though the phones
// themselves are simulated. Keep their native tool contract on macOS.
export const suitePlacements = Object.freeze({
  'worker-process-scenarios.mjs': { place: 'mini2', reason: 'Darwin original parent generation and native cwd inspection' },
  'cpu-use-scenarios.mjs': { place: 'mini2', reason: 'libproc CPU totals of exited children' },
  'mini2-scenarios.mjs': { place: 'mini2', reason: 'sandbox-exec and nested Darwin sandboxes' },
  'device-kit-ios-borrower-replacement-scenarios.mjs': { place: 'mini2', reason: 'fresh-launch WDA retry verifies the native Darwin lsof listener ownership' },
  'mini2-isolated-sim-scenarios.mjs': { place: 'mini2', mini2Mode: 'simulator', targeted: true,
    reason: 'owns a fresh CoreSimulator set and boots a blank iPhone simulator' },
  ...Object.fromEntries(['device-kit-ios-scenarios.mjs', 'device-kit-ios-alert-scenarios.mjs',
    'device-kit-ios-location-alert-scenarios.mjs', 'device-kit-ios-alert-busy-scenarios.mjs', 'device-kit-ios-tap-scenarios.mjs', 'device-kit-one-shot-scenarios.mjs',
    'device-kit-permission-scenarios.mjs', 'device-kit-ios-interaction-scenarios.mjs',
    'device-kit-read-concurrency-scenarios.mjs', 'device-kit-ios-springboard-lag-scenarios.mjs'].map(name => [name,
    { place: 'mini2', reason: 'Darwin iOS device tools and native process inspection' }])),
});

export function suiteRegistry(root, resTimeouts = {}) {
  const node = (name, source, extra) => ({ name, exe: process.execPath, args: suiteNodeArgs(source), source, ...extra });
  const python = (name, source, dir, pattern) => ({ name, exe: 'python3', source,
    args: ['-I', '-B', '-m', 'unittest', 'discover', '-s', dir, '-p', pattern, '-v'] });
  const resDir = 'scripts/res/test';
  const suites = sorted(path.join(root, 'scripts/test'), f => f.endsWith('-scenarios.mjs') || f === 'pipeline-invariants.mjs')
    .map(f => node(f, `scripts/test/${f}`, { ...suitePlacements[f],
      // The relay fixture needs the mini's Git LFS and zstd, not native Mini2 tools.
      ...(f === 'devbox-offroot-lfs-scenarios.mjs' ? { targeted: true } : {}),
      // Hundreds of serial CLI/approval probes finish in 272-273 seconds
      // alone but hit the 360-second deadline in a loaded landing shard.
      // Keep every probe and use the same workload budget as the tier matrix.
      ...(f === 'route-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // The serial reroute followers and settlement cases took 517-550s
      // in isolation and reached the 600s watchdog in a loaded landing shard.
      // Budget the full matrix separately; the fixture still bounds each child.
      ...(f === 'reroute-scenarios.mjs' ? { timeout: 900_000 } : {}),
      // The split queue contracts hit the generic 300s watchdog under gate
      // load. Inherit the queue budget in each split; case deadlines stay intact.
      ...(f === 'queue-decision-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // The native suite passes alone in 186-188s, but shared Mini2 load hit
      // the 300s outer watchdog before the snapshot and isolation checks finished.
      ...(f === 'mini2-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // This serial device-tool fixture takes 393s alone on Mini2 and passed 420s
      // beside four other native suites. Its individual checks stay bounded.
      ...(f === 'device-kit-ios-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // 211s alone and 232s in the parallel native batch.
      ...(f === 'device-kit-one-shot-scenarios.mjs' ? { timeout: 420_000 } : {}),
      // The serial permission/OCR and clearance matrix can exceed nine minutes
      // on shared Mini2, and took 658s in the parallel native batch.
      // The individual native and WDA read budgets stay bounded.
      ...(f === 'device-kit-ios-alert-scenarios.mjs' ? { timeout: 960_000 } : {}),
      // 170s beside two other suites on the loaded main mini.
      ...(f === 'device-kit-ios-location-alert-scenarios.mjs' ? { timeout: 420_000 } : {}),
      // 162s alone on Mini2; the real WDA timeouts it waits for leave little headroom under load.
      ...(f === 'device-kit-ios-alert-busy-scenarios.mjs' ? { timeout: 420_000 } : {}),
      // The native-focus matrix cold-starts and cleans up a dedicated runner per case.
      // It took 430s alone and 475s in the parallel native batch.
      ...(f === 'device-kit-ios-tap-scenarios.mjs' ? { timeout: 720_000 } : {}),
      // The additional recorder permission probes hit the 300s Mini2 watchdog.
      // Keep the serial proof and refusal checks and their individual deadlines.
      // 331s alone and 380s in the parallel native batch.
      ...(f === 'device-kit-ios-borrower-replacement-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // The serial startup/foreground matrix cold-starts a runner per refusal.
      // Leave headroom on shared devboxes without extending individual reads.
      ...(f === 'device-kit-wda-start-scenarios.mjs' ? { timeout: 960_000 } : {}),
      // Replacement is a chain of dependent installs, reads and registry checks.
      // The loaded devbox gate hit the 300s watchdog; each device call remains bounded.
      ...(f === 'device-kit-android-replacement-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // Screenrecord's serial CLI and lease readbacks took 261–263s alone
      // and hit 300s in a loaded devbox shard. Keep per-command bounds intact.
      ...(f === 'device-kit-screenrecord-scenarios.mjs' ? { timeout: 420_000 } : {}),
      // The tier matrix makes hundreds of serial CLI probes (263 seconds on
      // the fast sweep host). Keep every oracle and allow host CPU variation;
      // its individual fixture CLI calls retain a 10-second deadline.
      ...(f === 'tier-routing-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // The complete invariant workload passes alone in 206–208 seconds, but
      // the three-worker landing shard hit 300 seconds after all 10,000
      // snapshots, before its 1,000 stateful sequences finished. Keep every
      // case and assertion; give this CPU-heavy fixture the tier matrix budget.
      ...(f === 'pipeline-invariants.mjs' ? { timeout: 600_000 } : {}),
    }));
  const wdaStart = suites.find(suite => suite.name === 'device-kit-wda-start-scenarios.mjs');
  if (wdaStart) suites.push({ ...wdaStart, name: `${wdaStart.name}:prepared`, timeout: 300_000,
    targeted: true, overrides: { WDA_START_TEST_CASE: 'prepared' } });
  const devbox = suites.find(suite => suite.name === 'devbox-run-scenarios.mjs');
  if (devbox) for (const group of ['concurrency', 'employee-disk-reserve']) {
    suites.push({ ...devbox, name: `${devbox.name}:${group}`, targeted: true, overrides: { DEVBOX_TEST_CASE: group } });
  }
  const queue = suites.find(suite => suite.name === 'queue-decision-scenarios.mjs');
  if (queue) {
    suites.push({ ...queue, name: `${queue.name}:contracts`, args: [...queue.args, '--contracts-only'], targeted: true });
    for (const group of ['notices', 'recovery']) suites.push({ ...queue,
      name: `${queue.name}:contracts-${group}`, args: [...queue.args, '--contract-group', group], targeted: true, queueSplit: true });
    suites.push({ ...queue, name: `${queue.name}:cancel-unverified-rollback`,
      args: [...queue.args, '--handoff-only', '--case', 'cancel-unverified-rollback'], targeted: true });
    for (let batch = 1; batch <= 4; batch++) suites.push({ ...queue,
      name: `${queue.name}:part-${batch}`, args: [...queue.args, '--fixture-batch', `${batch}/4`], targeted: true, queueSplit: true });
  }
  suites.push(python('cleanup-python', 'scripts/resource-cleanup', 'scripts/resource-cleanup', 'test*.py'));
  for (const file of sorted(path.join(root, resDir), f => /^test_\w+\.py$/.test(f))) {
    suites.push(python(`res:${file}`, `${resDir}/${file}`, resDir, file));
  }
  const shapes = `${resDir}/output-shapes.mjs`;
  if (fs.existsSync(path.join(root, shapes))) suites.push(node('res:output-shapes.mjs', shapes, { timeout: 120_000 }));
  // The full res harness already runs these. Expose them for targeted gates
  // without running them a second time in a full sweep.
  for (const [name, timeout] of Object.entries(resTimeouts)) {
    suites.push(node(`res:${name}`, `${resDir}/run.mjs`, {
      source: `${resDir}/${name}`, overrides: { RES_TEST_SUITE: name, RES_TEST_EXCLUDE_SUITES: '' },
      timeout: timeout + 30_000, targeted: true,
    }));
  }
  return suites;
}

// Devbox and res code drive each other and their suites pin the shared
// contracts, so a change to either runs both families. On 2026-12-18 two such
// changes broke devbox suites which their own gates had not selected.
const resourceCode = /^scripts\/(?:res\/|(?:lib\/)?devbox)/;
const resourceSuite = /^(?:devbox-.*-scenarios\.mjs|res-scenarios\.mjs|res:.*)$/;

// Tests named by the diff are always run. For source changes, include suites
// in that tool's family, falling back to the whole gate for cross-cutting code
// or when there is no useful name match. This is deliberately not a proof of
// test coverage; use --all for changes that need the whole fleet.
export function landingSuites(registry, files, root) {
  const named = new Set();
  const add = predicate => registry.filter(predicate).forEach(s => named.add(s.name));
  for (const file of files) {
    if (/\.md$/i.test(file)) continue;
    // Targeted entries stay out, as in the full gate: res-scenarios runs each res one.
    if (resourceCode.test(file)) add(s => !s.targeted && resourceSuite.test(s.name));
    if (file === 'scripts/test/run-all.mjs' || file === 'scripts/landing-cli.json' || /^scripts\/lib\/suite-/.test(file)) {
      add(s => ['run-all-scenarios.mjs', 'suite-width-scenarios.mjs', 'landing-concurrency-scenarios.mjs', 'land-scenarios.mjs'].includes(s.name));
      continue;
    }
    const exact = registry.find(s => s.source === file);
    if (exact) { named.add(exact.name); continue; }
    if (file.startsWith('scripts/res/test/')) continue;
    if (file.startsWith('scripts/test/') || file.startsWith('scripts/hooks/') || file.startsWith('templates/')) return null;
    if (file.startsWith('scripts/resource-cleanup/')) { named.add('cleanup-python'); continue; }
    if (file.startsWith('scripts/res/')) {
      const stem = path.basename(file).replace(/\.[^.]+$/, '');
      add(s => s.name.startsWith(`${stem}-`) || (/^scripts\/res\/(?:res|mini2_control\.py|dynamic_capacity\.py)$/.test(file) && s.name === 'mini2-scenarios.mjs'));
      continue;
    }
    if (file.startsWith('scripts/')) {
      const stem = path.basename(file).replace(/\.[^.]+$/, '').replace(/-hook$/, '');
      const family = file === 'scripts/mini2-run.mjs' ? 'mini2' : stem;
      const matches = registry.filter(s => !s.targeted && s.name.startsWith(`${family}-`));
      if (matches.length) { for (const s of matches) named.add(s.name); continue; }
      // For an internal helper with no family suite, use its actual callers
      // before escalating to a whole sweep. Do not pull every consumer of a
      // shared runner into a gate when its own family exercises that runner.
      const related = root ? selectChangedSuites(root, registry.filter(s => !s.targeted).map(s => s.name), [file]) : [];
      if (!related.length) return null;
      for (const name of related) named.add(name);
    } else if (!/\.md$/.test(file)) return null;
  }
  return named.size ? [...named].sort() : registry.filter(s => s.name === 'pipeline-invariants.mjs').map(s => s.name);
}
