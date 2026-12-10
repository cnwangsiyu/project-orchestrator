import { readProjectAliases } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const event = 'device-app-version';
const versionPattern = /^\d+(?:\.\d+)*\/\d+$/;

export function logDeviceAppLoanSettlement(root, device, bundle, project, row, reason) {
  const loan = row.replacement;
  const detail = { bundle, borrower: row.project, borrowerTask: row.task, owner: loan.owner,
    ownerTask: loan.task, reason, appActions: false, installedName: row.name, installedVersion: row.version };
  fs.appendFileSync(path.join(root, 'log.tsv'), [new Date().toISOString(), 'device-app-loan-settle', device,
    project, JSON.stringify(detail)].join('\t') + '\n', { mode: 0o600 });
}

export function logDeviceAppLoanRefresh(root, device, bundle, previous, next) {
  const pin = ({ sha256, artifact }) => ({ sha256, artifact: artifact ?? null });
  const detail = { bundle, task: next.task, approvedBy: next.approvedBy, previous: pin(previous), replacement: pin(next) };
  fs.appendFileSync(path.join(root, 'log.tsv'), [new Date().toISOString(), 'device-app-loan-refresh', device,
    next.project, JSON.stringify(detail)].join('\t') + '\n', { mode: 0o600 });
}

export function logDeviceAppLoanReturn(root, device, bundle, row, loan, expiresAt) {
  const detail = { bundle, borrower: loan.borrower ?? row.project, borrowerTask: loan.borrowerTask ?? row.task, owner: loan.owner, task: loan.task,
    loanAt: loan.loanStartedAt ?? new Date(row.at * 1000).toISOString(), expiresAt,
    reason: 'expired', installedName: row.name, installedVersion: row.version };
  fs.appendFileSync(path.join(root, 'log.tsv'), [new Date().toISOString(), 'device-app-loan-return', device,
    loan.owner, JSON.stringify(detail)].join('\t') + '\n', { mode: 0o600 });
}

export function logDeviceAppVersion(root, device, bundle, project, version) {
  if (!versionPattern.test(version)) return;
  const line = [new Date().toISOString(), event, device, project, JSON.stringify({ bundle, version })].join('\t');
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
