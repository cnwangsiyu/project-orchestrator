import fs from 'node:fs';
import path from 'node:path';
import { readRegularFile, withLock, writeJson } from './shared-file.mjs';

const GiB = 2 ** 30;
const measured = value => Number.isFinite(value) && value > 0;
const fileFor = (directory, place, name) => path.join(directory, place, name.replaceAll(/[^\w.-]/g, '_') + '.json');

export function suiteMemory(directory, place, name) {
  try {
    const row = JSON.parse(readRegularFile(fileFor(directory, place, name)));
    return row.suite === name && measured(row.peakRssBytes) ? row.peakRssBytes : 0;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return 0;
    throw error;
  }
}

export function saveSuiteMemory(directory, place, rows) {
  fs.mkdirSync(path.join(directory, place), { recursive: true });
  for (const row of rows) {
    if (!measured(row.peakRssBytes)) continue;
    const file = fileFor(directory, place, row.file);
    withLock(file, () => writeJson(file, { suite: row.file,
      peakRssBytes: Math.max(suiteMemory(directory, place, row.file), row.peakRssBytes) }));
  }
}

export function suiteMemoryGiB(directory, place, names, parallel = 1) {
  const peaks = names.map(name => suiteMemory(directory, place, name)).sort((a, b) => b - a);
  // Native claims must meet the controller's 0.25 GiB memory minimum.
  // Other unknown usage retains a one-byte request; observed RSS gets 2x headroom.
  const minimumBytes = place === 'mini2' ? GiB / 4 : 1;
  return (Math.max(minimumBytes, peaks.slice(0, parallel).reduce((sum, peak) => sum + peak * 2, 0)) / GiB).toFixed(9);
}
