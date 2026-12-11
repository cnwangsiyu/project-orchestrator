import fs from 'node:fs';
import path from 'node:path';
import { readRegularFile, withLock, writeJson } from './shared-file.mjs';

const GiB = 2 ** 30;
const measured = value => Number.isFinite(value) && value > 0;
const fileFor = (directory, place, name) => path.join(directory, place, name.replaceAll(/[^\w.-]/g, '_') + '.json');

function suiteUsage(directory, place, name) {
  try {
    const row = JSON.parse(readRegularFile(fileFor(directory, place, name)));
    if (row?.suite === name) return row;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return {};
}

export function suiteMemory(directory, place, name) {
  const { peakRssBytes } = suiteUsage(directory, place, name);
  return measured(peakRssBytes) ? peakRssBytes : 0;
}

export function saveSuiteUsage(directory, place, rows) {
  fs.mkdirSync(path.join(directory, place), { recursive: true });
  for (const row of rows) {
    const hasRss = measured(row.peakRssBytes);
    const hasCpu = row.pass === true && row.exit === 0 && !row.error && measured(row.cpuCores);
    if (!hasRss && !hasCpu) continue;
    const file = fileFor(directory, place, row.file);
    withLock(file, () => {
      const previous = suiteUsage(directory, place, row.file);
      const peakRssBytes = Math.max(measured(previous.peakRssBytes) ? previous.peakRssBytes : 0, hasRss ? row.peakRssBytes : 0);
      const cpuCores = Math.max(measured(previous.cpuCores) ? previous.cpuCores : 0, hasCpu ? row.cpuCores : 0);
      writeJson(file, { suite: row.file, ...(peakRssBytes ? { peakRssBytes } : {}), ...(cpuCores ? { cpuCores } : {}) });
    });
  }
}

export function suiteCpuProfile(directory, place, names) {
  const samples = names.map(name => suiteUsage(directory, place, name).cpuCores);
  // Charge the largest possible concurrent set. A partially known selection
  // still reserves one core for each missing sample; round up measured peaks.
  const budgets = samples.map(cpu => measured(cpu) ? Math.ceil(cpu * 4) / 4 : 1).sort((a, b) => b - a);
  return { measured: samples.filter(measured).length, total: names.length,
    cores: parallel => budgets.slice(0, parallel).reduce((sum, cores) => sum + cores, 0) || 1 };
}

export function suiteMemoryGiB(directory, place, names, parallel = 1) {
  const peaks = names.map(name => suiteMemory(directory, place, name)).sort((a, b) => b - a);
  // Native claims must meet the controller's 0.25 GiB memory minimum.
  // Other unknown usage retains a one-byte request; observed RSS gets 2x headroom.
  const minimumBytes = place === 'mini2' ? GiB / 4 : 1;
  return (Math.max(minimumBytes, peaks.slice(0, parallel).reduce((sum, peak) => sum + peak * 2, 0)) / GiB).toFixed(9);
}
