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
export const storageInterrupted = error => /^(?:LEASE|CANCELLED|PREEMPTED)/.test(error.kind ?? '');

export function storageThresholds(env) {
  const limit = (key, fallback) => {
    const value = env[key];
    if (value === undefined) return fallback;
    const parsed = bytes(value);
    if (!parsed) throw Error(`${key} must be a positive integer in bytes`);
    return parsed;
  };
  return { maxDynamicBytes: limit('RES_DEVICE_APP_DATA_MAX_BYTES', 8_000_000_000),
    minInstallerUsableBytes: limit('RES_DEVICE_INSTALLER_MIN_FREE_BYTES', 3_000_000_000) };
}

export function storageWarnings(app, storage, limits) {
  const warnings = [];
  if (Number.isSafeInteger(app.dynamicBytes) && app.dynamicBytes > limits.maxDynamicBytes) warnings.push('APP_DATA_HIGH');
  if (Number.isSafeInteger(storage.installerUsableBytes) && storage.installerUsableBytes < limits.minInstallerUsableBytes) {
    warnings.push('INSTALLER_SPACE_LOW');
  }
  return warnings;
}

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
          if (storageInterrupted(error)) throw error;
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
  async function iosSizes(command, args, timeout) {
    const inventory = JSON.parse(await execute('pymobiledevice3', ['apps', command, ...args, '--calculate-sizes', '--udid', target],
      'iOS app sizes', { timeout }));
    if (!inventory || Array.isArray(inventory) || typeof inventory !== 'object') throw Error('invalid iOS inventory');
    return inventory;
  }
  async function androidApkBytes(bundle) {
    // Count all installed APKs, including splits. Never touch an app's data directory.
    const paths = (await shell(['pm', 'path', '--user', '0', bundle], 'installed APK paths')).split(/\r?\n/)
      .map(row => row.match(/^package:(\/[^\r\n]+\.apk)$/)?.[1]);
    if (paths.every(Boolean)) {
      try {
        const sizes = (await shell(['stat', '-c', '%s', ...paths], 'installed APK sizes')).split(/\r?\n/);
        if (sizes.length === paths.length) return sum(sizes.map(bytes));
      } catch (error) { if (error.kind !== 'COMMAND_FAILED') throw error; }
    }
    return null;
  }
  async function appsBySize() {
    if (ios) {
      const inventory = await iosSizes('list', ['--type', 'User'], 90_000);
      return Object.entries(inventory).map(([bundle, app]) => ({ bundle,
        sizeBytes: sum([bytes(app.StaticDiskUsage), bytes(app.DynamicDiskUsage)]) }));
    }
    const list = await shell(['pm', 'list', 'packages', '-3', '--user', '0'], 'third-party packages');
    const rows = [];
    for (const line of list.split(/\r?\n/).filter(Boolean)) {
      const bundle = line.match(/^package:([\w.]+)$/)?.[1];
      if (!bundle) throw Error('invalid Android inventory');
      rows.push({ bundle, sizeBytes: await androidApkBytes(bundle) });
    }
    return rows;
  }
  async function appStorage(bundle) {
    let installed = unknown, staticBytes = null, dynamicBytes = null;
    try {
      if (ios) {
        const apps = await iosSizes('query', [bundle], 15_000);
        if (!Object.hasOwn(apps, bundle)) installed = false;
        else {
          const app = apps[bundle];
          if (!app || typeof app !== 'object' || Array.isArray(app)) throw Error('invalid iOS app metadata');
          installed = true;
          staticBytes = bytes(app.StaticDiskUsage);
          dynamicBytes = bytes(app.DynamicDiskUsage);
        }
      } else {
        const list = await shell(['pm', 'list', 'packages', '--user', '0', bundle], 'installed package');
        installed = list.split(/\r?\n/).includes(`package:${bundle}`);
        if (installed) staticBytes = await androidApkBytes(bundle);
      }
    } catch (error) {
      if (storageInterrupted(error)) throw error;
    }
    return { bundle, installed, staticBytes: staticBytes ?? unknown, dynamicBytes: dynamicBytes ?? unknown,
      totalBytes: sum([staticBytes, dynamicBytes]) ?? unknown,
      sizeSource: ios ? 'installation_proxy' : 'installed_apks' };
  }
  return { storage, appsBySize, appStorage, installSize: async (file, { core = false } = {}) => {
    const size = JSON.parse(await execute('python3', ['-B', '-c', estimate, file, core ? 'core' : 'staged'], 'install space estimate'));
    const { expandedBytes, stagingBytes, marginBytes, neededBytes } = size;
    if (bytes(neededBytes) === null || !neededBytes || sum([expandedBytes, stagingBytes, marginBytes].map(bytes)) !== neededBytes) {
      throw Error('invalid install space estimate');
    }
    return size;
  } };
}
