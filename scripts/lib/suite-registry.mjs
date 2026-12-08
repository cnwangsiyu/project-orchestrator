import fs from 'node:fs';
import path from 'node:path';
import { suiteNodeArgs } from './suite-direct-hint.mjs';

const sorted = (dir, include) => fs.readdirSync(dir).filter(include).sort();

export function suiteRegistry(root, resTimeouts = {}) {
  const node = (name, source, extra) => ({ name, exe: process.execPath, args: suiteNodeArgs(source), source, ...extra });
  const python = (name, source, dir, pattern) => ({ name, exe: 'python3', source,
    args: ['-I', '-B', '-m', 'unittest', 'discover', '-s', dir, '-p', pattern, '-v'] });
  const resDir = 'scripts/res/test';
  const suites = sorted(path.join(root, 'scripts/test'), f => f.endsWith('-scenarios.mjs') || f === 'pipeline-invariants.mjs')
    .map(f => node(f, `scripts/test/${f}`));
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

// Tests named by the diff are always run. For source changes, include suites
// in that tool's family, falling back to the whole gate for cross-cutting code
// or when there is no useful name match. This is deliberately not a proof of
// test coverage; use --all for changes that need the whole fleet.
export function landingSuites(registry, files) {
  const named = new Set();
  const add = predicate => registry.filter(predicate).forEach(s => named.add(s.name));
  for (const file of files) {
    const exact = registry.find(s => s.source === file);
    if (exact) { named.add(exact.name); continue; }
    if (file.startsWith('scripts/res/test/')) {
      add(s => s.name === 'res-scenarios.mjs' || s.name.startsWith('res:test_') || s.name === 'res:output-shapes.mjs');
      continue;
    }
    if (file.startsWith('scripts/test/') || file.startsWith('scripts/hooks/') || file.startsWith('templates/')) return null;
    if (file.startsWith('scripts/resource-cleanup/')) { named.add('cleanup-python'); continue; }
    if (file.startsWith('scripts/res/')) {
      add(s => s.name === 'res-scenarios.mjs' || s.name.startsWith('res:test_') || s.name === 'res:output-shapes.mjs');
      const stem = path.basename(file).replace(/\.[^.]+$/, '');
      add(s => s.name.startsWith(`${stem}-`));
      continue;
    }
    if (file.startsWith('scripts/')) {
      const stem = path.basename(file).replace(/\.[^.]+$/, '').replace(/-hook$/, '');
      const matches = registry.filter(s => s.name.startsWith(`${stem}-`));
      if (!matches.length) return null;
      for (const s of matches) named.add(s.name);
    } else if (!/\.md$/.test(file)) return null;
  }
  return named.size ? [...named].sort() : ['pipeline-invariants.mjs'];
}
