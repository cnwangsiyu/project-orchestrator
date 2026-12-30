import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withStdinFile } from './stdin-file.mjs';
import { suiteRegistry, suitePlacements, landingSuites } from './suite-registry.mjs';

// A landing checkout can advance in place. A fresh process also reloads the
// registry's dependencies, so Node's module cache cannot retain the prior tree.
export function candidateSuites(root, resTimeouts = {}, files) {
  let loaded;
  if (fs.existsSync(path.join(root, 'scripts/lib/suite-registry.mjs'))) {
    const child = withStdinFile(JSON.stringify({ root, resTimeouts, files }), stdin => spawnSync(process.execPath, ['--input-type=module', '-e', `
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const { root, resTimeouts, files } = JSON.parse(fs.readFileSync(0, 'utf8'));
const { suiteRegistry, suitePlacements, landingSuites } = await import(
  pathToFileURL(path.join(root, 'scripts/lib/suite-registry.mjs')).href);
const registry = suiteRegistry(root, resTimeouts);
console.log(JSON.stringify({ registry, placements: suitePlacements,
  selected: files === undefined ? undefined : landingSuites(registry, files, root) }));
`], { cwd: root, stdio: [stdin, 'pipe', 'pipe'], encoding: 'utf8',
      timeout: 30_000, maxBuffer: 16 * 2 ** 20 }));
    if (child.error || child.signal || child.status !== 0)
      throw Error(`candidate suite registry unavailable (${child.error?.code || child.signal || child.status})`);
    try { loaded = JSON.parse(child.stdout); }
    catch { throw Error('invalid candidate suite registry'); }
    if (!Array.isArray(loaded.registry) || !loaded.placements || typeof loaded.placements !== 'object')
      throw Error('invalid candidate suite registry');
  } else {
    // Older pins predate the registry module and use the compatibility runner.
    const registry = suiteRegistry(root, resTimeouts);
    loaded = { registry, placements: suitePlacements,
      selected: files === undefined ? undefined : landingSuites(registry, files, root) };
  }
  return { ...loaded, suiteTarget: name => loaded.placements[name]?.place ?? 'devbox' };
}
