import { readProjectAliases } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const event = 'device-app-version';
const versionPattern = /^\d+(?:\.\d+)*\/\d+$/;

export function logDeviceAppVersion(root, device, bundle, project, version) {
  if (!versionPattern.test(version)) return;
  const line = [new Date().toISOString(), event, device, project, JSON.stringify({ bundle, version })].join('\t');
  fs.appendFileSync(path.join(root, 'log.tsv'), line + '\n', { mode: 0o600 });
}

export function logDeviceAppLoanRefresh(root, device, bundle, previous, loan) {
  const pin = ({ sha256, artifact }) => ({ sha256, artifact: artifact ?? null });
  const detail = { bundle, task: loan.task, approvedBy: loan.approvedBy, previous: pin(previous), replacement: pin(loan) };
  const line = [new Date().toISOString(), 'device-app-loan-refresh', device, loan.project, JSON.stringify(detail)].join('\t');
  fs.appendFileSync(path.join(root, 'log.tsv'), line + '\n', { mode: 0o600 });
}

export async function lastDeviceAppVersion(root, device, bundle, owner) {
  const file = path.join(root, 'log.tsv');
  const prefixes = readProjectAliases(root).names(owner).map(project => `\t${event}\t${device}\t${project}\t`);
  const stream = fs.createReadStream(file);
  let latest;
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      const index = line.indexOf('\t');
      const prefix = index >= 0 && prefixes.find(value => line.startsWith(value, index));
      if (!prefix) continue;
      let entry;
      try { entry = JSON.parse(line.slice(index + prefix.length)); } catch { continue; }
      if (entry?.bundle === bundle && typeof entry.version === 'string' && versionPattern.test(entry.version)) latest = entry.version;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    stream.destroy();
  }
  return latest;
}
