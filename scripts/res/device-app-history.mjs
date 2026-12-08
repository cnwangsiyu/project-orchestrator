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

export async function lastDeviceAppVersion(root, device, bundle, owner) {
  const file = path.join(root, 'log.tsv');
  const prefix = `\t${event}\t${device}\t${owner}\t`;
  const stream = fs.createReadStream(file);
  let latest;
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
      const index = line.indexOf('\t');
      if (index < 0 || !line.startsWith(prefix, index)) continue;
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
