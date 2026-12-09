// Measure on the device host: a mini2 artifact path need not exist on the controller.
const estimate = String.raw`
import os, pathlib, sys, zipfile
p = pathlib.Path(sys.argv[1])
if p.is_dir():
    size = sum(os.lstat(os.path.join(root, f)).st_size for root, _, files in os.walk(p) for f in files)
    required = 2 * size
elif p.suffix == '.ipa':
    with zipfile.ZipFile(p) as z:
        required = p.stat().st_size + sum(e.file_size for e in z.infolist() if e.filename.startswith('Payload/'))
else:
    required = 3 * p.stat().st_size
print(required + 64 * 1024**2)`;

const bytes = value => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const sum = values => values.length && values.every(v => v !== null) ? bytes(values.reduce((a, b) => a + b, 0)) : null;

export function deviceStorage({ ios, target, execute, shell }) {
  async function storage() {
    let freeBytes, totalBytes;
    if (ios) {
      const output = await execute('ideviceinfo', ['-u', target, '-q', 'com.apple.disk_usage'], 'iOS data volume');
      const field = name => bytes(output.match(new RegExp(`^\\s*${name}: (\\d+)\\s*$`, 'm'))?.[1]);
      freeBytes = field('TotalDataAvailable'); totalBytes = field('TotalDataCapacity');
    } else {
      const output = await shell(['df', '-k', '/data'], 'Android data volume');
      const row = output.match(/^\S+\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+\/data\s*$/m);
      totalBytes = bytes(Number(row?.[1]) * 1024); freeBytes = bytes(Number(row?.[2]) * 1024);
    }
    if (freeBytes === null || !totalBytes || freeBytes > totalBytes) throw Error('data volume size unavailable');
    return { freeBytes, totalBytes };
  }
  async function appsBySize() {
    if (ios) {
      const inventory = JSON.parse(await execute('pymobiledevice3', ['apps', 'list', '--type', 'User', '--calculate-sizes', '--udid', target], 'iOS app sizes', { timeout: 90_000 }));
      if (!inventory || Array.isArray(inventory) || typeof inventory !== 'object') throw Error('invalid iOS inventory');
      return Object.entries(inventory).map(([bundle, app]) => ({ bundle,
        sizeBytes: sum([bytes(app.StaticDiskUsage), bytes(app.DynamicDiskUsage)]) }));
    }
    const list = await shell(['pm', 'list', 'packages', '-3', '--user', '0'], 'third-party packages');
    const rows = [];
    for (const line of list.split(/\r?\n/).filter(Boolean)) {
      const bundle = line.match(/^package:([\w.]+)$/)?.[1];
      if (!bundle) throw Error('invalid Android inventory');
      let sizeBytes = null;
      // Count all installed APKs, including splits. Never touch an app's data directory.
      const paths = (await shell(['pm', 'path', '--user', '0', bundle], 'installed APK paths')).split(/\r?\n/)
        .map(row => row.match(/^package:(\/[^\r\n]+\.apk)$/)?.[1]);
      if (paths.every(Boolean)) {
        try {
          const sizes = (await shell(['stat', '-c', '%s', ...paths], 'installed APK sizes')).split(/\r?\n/);
          if (sizes.length === paths.length) sizeBytes = sum(sizes.map(bytes));
        } catch (error) { if (error.kind !== 'COMMAND_FAILED') throw error; }
      }
      rows.push({ bundle, sizeBytes });
    }
    return rows;
  }
  return { storage, appsBySize, neededBytes: async file => {
    const needed = bytes(await execute('python3', ['-B', '-c', estimate, file], 'install space estimate'));
    if (!needed) throw Error('invalid install space estimate');
    return needed;
  } };
}
