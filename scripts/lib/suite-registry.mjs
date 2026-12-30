import fs from 'node:fs';
import path from 'node:path';
import { selectChangedSuites } from './suite-selection.mjs';
import { suiteNodeArgs } from './suite-direct-hint.mjs';

const sorted = (dir, include) => fs.readdirSync(dir).filter(include).sort();

// These suites use native Darwin tools. The other device suites run on devboxes:
// their phones and Apple tools are fixtures, and the one native tool they need,
// the lsof listener probe of device-wda.py, is answered from /proc there
// (fixtures/linux-wda). device-wda-listener.py checks both answers.
// `alsoNightlyOn: 'mini2'` marks a suite that moved from a Mac to devboxes. night-suites.mjs
// runs it there once a night, outside the gate, for a fault that shows only on a Mac.
export const suitePlacements = Object.freeze({
  'worker-process-scenarios.mjs': { place: 'mini2', reason: 'Darwin original parent generation and native cwd inspection' },
  'cpu-use-scenarios.mjs': { place: 'mini2', reason: 'libproc CPU totals of exited children' },
  'mini2-scenarios.mjs': { place: 'mini2', reason: 'sandbox-exec and nested Darwin sandboxes' },
  'mini2-res-scenarios.mjs': { place: 'mini2', reason: 'Darwin ps, flock and signal behavior of the resource controllers' },
  'device-kit-ios-interaction-scenarios.mjs': { place: 'mini2', reason: 'the native Darwin lsof listener contract, and the device commands on a Mac' },
  'mini2-isolated-sim-scenarios.mjs': { place: 'mini2', mini2Mode: 'simulator', targeted: true,
    reason: 'owns a fresh CoreSimulator set and boots a blank iPhone simulator' },
  ...Object.fromEntries([
    'ios', 'ios-alert', 'ios-location-alert', 'ios-alert-busy', 'ios-tap', 'one-shot', 'permission', 'read-concurrency',
    'ios-springboard-lag', 'ios-borrower-replacement',
  ].map(name => [`device-kit-${name}-scenarios.mjs`, { place: 'devbox', alsoNightlyOn: 'mini2',
    reason: 'fixture phones and tools; it ran on a Mac until 2026-12-30' }])),
});

// Long suites whose parts are independent. A gate on several workers runs the
// parts side by side and reports one result; fixtures/suite-part.mjs selects them.
const suiteParts = Object.freeze({
  'devbox-run-scenarios.mjs': 6,
  'device-kit-ios-alert-scenarios.mjs': 5,
  'device-kit-ios-borrower-replacement-scenarios.mjs': 3,
  'device-kit-ios-tap-scenarios.mjs': 2,
  'res-scenarios.mjs': 5,
  'reroute-scenarios.mjs': 8,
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
      // The serial reroute followers and settlement cases took 517-550s
      // in isolation and reached the 600s watchdog in a loaded landing shard.
      // Budget the full matrix separately; the fixture still bounds each child.
      ...(f === 'reroute-scenarios.mjs' ? { timeout: 900_000 } : {}),
      // The split queue contracts hit the generic 300s watchdog under gate
      // load. Inherit the queue budget in each split; case deadlines stay intact.
      ...(f === 'queue-decision-scenarios.mjs' ? { timeout: 600_000 } : {}),
      // This serial device-tool fixture took 393s alone on Mini2 and passed 420s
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
      // Each of these cold-starts a runner per case, and a busy devbox gate
      // slows every device suite by 1.5-1.7 times. Split a suite before its
      // time alone passes 300s instead of raising this.
      ...(/^device-kit-wda-(?:start|recovery|raw-tap|prepared|prepared-guards)-scenarios\.mjs$/.test(f) ? { timeout: 600_000 } : {}),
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
  for (const [name, count] of Object.entries(suiteParts)) {
    const suite = suites.find(suite => suite.name === name);
    if (suite) for (let part = 1; part <= count; part++) suites.push({ ...suite, name: `${name}:part-${part}`, partOf: name,
      targeted: true, overrides: { SUITE_PART: `${part}/${count}` } });
  }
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
      add(s => s.name.startsWith(`${stem}-`) || (/^scripts\/res\/(?:res|mini2_control\.py|dynamic_capacity\.py)$/.test(file) && ['mini2-scenarios.mjs', 'mini2-res-scenarios.mjs'].includes(s.name)));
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
