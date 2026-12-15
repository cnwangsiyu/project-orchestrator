// Measure on the device host: a mini2 artifact path need not exist on the controller.
const estimate = String.raw`
import json, os, pathlib, stat, sys, zipfile
p = pathlib.Path(sys.argv[1])
core = sys.argv[2] == 'core'
margin = 64 * 1024**2
if p.is_dir():
    expanded = sum(st.st_size for root, _, files in os.walk(p) for f in files
                   if stat.S_ISREG((st := os.lstat(os.path.join(root, f))).st_mode))
    staging = 0 if core else expanded
elif p.suffix == '.ipa':
    with zipfile.ZipFile(p) as z:
        expanded = sum(e.file_size for e in z.infolist() if e.filename.startswith('Payload/') and not e.is_dir())
    staging = p.stat().st_size
else:
    expanded = p.stat().st_size
    staging = 2 * expanded
print(json.dumps(dict(expandedBytes=expanded, stagingBytes=staging, marginBytes=margin,
                      neededBytes=expanded + staging + margin)))`;

const unknown = 'UNVERIFIED';
const bytes = value => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
const sum = values => values.length && values.every(v => v !== null) ? bytes(values.reduce((a, b) => a + b, 0)) : null;
const field = (output, name) => {
  const matches = [...output.matchAll(new RegExp(`^[ \\t]*${name}:[ \\t]*(\\d+)[ \\t]*\\r?$`, 'gm'))];
  return matches.length === 1 ? bytes(matches[0][1]) : null;
};
const interrupted = error => /^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '');

export function installerSpaceGap(freeBytes, installerUsableBytes) {
  return Number.isSafeInteger(freeBytes) && Number.isSafeInteger(installerUsableBytes)
    && freeBytes >= 2 * installerUsableBytes && freeBytes - installerUsableBytes >= 1024 ** 3
    ? 'iOS installer space is far below reported general free space. Some space may be purgeable but not reclaimable by the installer. Coordinate a reboot or guarded removal of approved test apps, then recheck.'
    : undefined;
}

export function iosInstallerRefusal(result) {
  if (result.code === 0 || result.timedOut) return;
  const output = result.stderr.toString();
  if (!/IXUserPresentableErrorDomain\s+error\s+11\b/.test(output)) return;
  const match = output.match(/\b(\d+) bytes needed, (\d+) bytes available \((\d+) free, (\d+) purg(?:e)?able\)/i);
  if (!match) return;
  const [neededBytes, availableBytes, freeBytes, purgeableBytes] = match.slice(1).map(bytes);
  if ([neededBytes, availableBytes, freeBytes, purgeableBytes].includes(null)
    || availableBytes >= neededBytes || sum([freeBytes, purgeableBytes]) !== availableBytes) return;
  return { neededBytes, availableBytes, freeBytes, purgeableBytes, source: 'IXUserPresentableErrorDomain:11' };
}

export function deviceStorage({ ios, target, execute, shell }) {
  async function storage() {
    let freeBytes, totalBytes;
    if (ios) {
      const read = async (...args) => {
        try { return await execute(...args); }
        catch (error) {
          if (interrupted(error)) throw error;
          return '';
        }
      };
      const usage = await read('ideviceinfo', ['-u', target, '-q', 'com.apple.disk_usage'], 'iOS data volume', { timeout: 8000 });
      freeBytes = field(usage, 'TotalDataAvailable'); totalBytes = field(usage, 'TotalDataCapacity');
      if (totalBytes === null || totalBytes === 0 || freeBytes > totalBytes) freeBytes = totalBytes = null;
      // AFC_GET_DEVINFO reports data-volume free blocks, not InstallCoordination's
      // private, per-request purgeable allowance. Never treat either as a promise.
      const afc = await read('sh', ['-c', 'printf "devinfo --plain\\nquit\\n" | "$device_tool" -u "$1"', 'ios-space', target],
        'iOS data-volume free blocks', { deviceTool: 'afcclient', timeout: 8000, outputLimit: 16_000 });
      // readline can prefix the first field with a colored prompt. Do not
      // decode model, addresses, or any other values from this service.
      const disk = afc.replace(/\x1b\[[\d;]*m/g, '').replace(/^afc:[^\r\n]*? > /gm, '');
      const afcFree = field(disk, 'FSFreeBytes'), afcTotal = field(disk, 'FSTotalBytes');
      const installerFreeBytes = afcFree !== null && afcTotal > 0 && afcFree <= afcTotal ? afcFree : unknown;
      const warning = installerSpaceGap(freeBytes, installerFreeBytes);
      return { freeBytes: freeBytes ?? unknown, totalBytes: totalBytes ?? unknown,
        installerUsableBytes: installerFreeBytes, installerSpaceSource: installerFreeBytes === unknown ? unknown : 'afc:FSFreeBytes',
        installerSpaceConfidence: installerFreeBytes === unknown ? unknown : 'FREE_BLOCKS_ESTIMATE', installerPurgeableBytes: unknown,
        ...(warning && { warning }) };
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
  return { storage, appsBySize, installSize: async (file, { core = false } = {}) => {
    const size = JSON.parse(await execute('python3', ['-B', '-c', estimate, file, core ? 'core' : 'staged'], 'install space estimate'));
    const { expandedBytes, stagingBytes, marginBytes, neededBytes } = size;
    if (bytes(neededBytes) === null || !neededBytes || sum([expandedBytes, stagingBytes, marginBytes].map(bytes)) !== neededBytes) {
      throw Error('invalid install space estimate');
    }
    return size;
  } };
}
