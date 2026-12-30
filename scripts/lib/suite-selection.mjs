import fs from 'node:fs';
import path from 'node:path';

const dependency = /(?:\bfrom\s+|\bimport(?:\s*\(\s*|\s+)|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const stem = file => path.posix.basename(file).replace(/-scenarios\.mjs$|\.[^.]+$/g, '');

export function selectChangedSuites(root, names, changed) {
  root = fs.realpathSync(root);
  const files = new Set(changed), stems = new Set(changed.map(stem));
  const sources = new Map();
  function source(file) {
    if (!file.startsWith('scripts/') || !/\.[cm]?js$/.test(file)) return '';
    if (!sources.has(file)) {
      const target = path.join(root, file);
      try {
        if (fs.lstatSync(target).isFile() && fs.realpathSync(target) === target) sources.set(file, fs.readFileSync(target, 'utf8'));
        else sources.set(file, '');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        sources.set(file, '');
      }
    }
    return sources.get(file);
  }
  function touches(file, seen) {
    if (files.has(file)) return true;
    if (seen.has(file)) return false;
    seen.add(file);
    for (const match of source(file).matchAll(dependency)) {
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1]));
      if (rel.startsWith('scripts/') && touches(rel, seen)) return true;
    }
    return false;
  }
  return names.filter(name => {
    if (name === 'res-scenarios.mjs' && changed.some(file => file.startsWith('scripts/res/'))) return true;
    if (['mini2-scenarios.mjs', 'mini2-res-scenarios.mjs'].includes(name) && changed.some(file => /^scripts\/res\/(?:[^/]+\.py|test\/test_.*\.py|test\/output-shapes\.mjs)$/.test(file))) return true;
    if (name.startsWith('res:')) return files.has(`scripts/res/test/${name.slice(4)}`) ||
      (name.startsWith('res:test_') && changed.some(file => /^scripts\/res\/[^/]+\.py$/.test(file)));
    if (name === 'cleanup-python') return changed.some(file => file.startsWith('scripts/resource-cleanup/'));
    const file = `scripts/test/${name}`;
    if (stems.has(stem(name)) || touches(file, new Set())) return true;
    // Some scenarios invoke a script as a subprocess rather than importing it.
    const text = source(file);
    return changed.some(rel => rel.startsWith('scripts/') && text.includes(rel));
  });
}
