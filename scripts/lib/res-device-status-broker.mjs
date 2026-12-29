import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath } from './launch-paths.mjs';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';

const res = fileURLToPath(new URL('../res/res', import.meta.url));
const profiles = new URL('../../references/device-profiles.json', import.meta.url);
const kitDirs = [new URL('../', import.meta.url), new URL('../../references/', import.meta.url)].map(url => fileURLToPath(url));
const { O_WRONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;

// Opening a device's FIFO for reading is the entire request. There is no
// caller-supplied argv, cwd, environment, path, or data to interpret on the host.
// The pipes live outside the worker's write roots; no socket grant is needed.
export function startResDeviceStatusBroker(root, { queryPython, writableRoots = [], probeEnv = {} } = {}) {
  const parent = path.join(root, 'tmp');
  const covers = (dir, file) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  const writable = value => writableRoots.some(dir => covers(dir, canonicalPath(value)));
  // The launcher must not run its kit checkout on the host if the worker can
  // edit any of the broker's scripts, helpers or profile files.
  if (writable(parent) || kitDirs.map(dir => canonicalPath(dir))
    .some(kit => writableRoots.some(dir => covers(dir, kit) || covers(kit, dir)))) return;
  const home = os.homedir();
  const env = { ...probeEnv, HOME: home, RES_DIR: root,
    PATH: (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir) && !writable(dir)).join(path.delimiter),
  };
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'DEVELOPER_DIR']) {
    const dir = process.env[key];
    if (dir && path.isAbsolute(dir) && !writable(dir)) env[key] = dir;
  }
  if (process.env.RES_ADB !== undefined) {
    const adb = process.env.RES_ADB;
    env.RES_ADB = (path.isAbsolute(adb) && !writable(adb)) || !adb.includes(path.sep) ? adb : '';
  }
  if (queryPython && !writable(queryPython)) env.RES_QUERY_PYTHON = queryPython;
  const devices = Object.entries(JSON.parse(fs.readFileSync(profiles, 'utf8')).devices)
    .filter(([id, profile]) => /^[a-z0-9-]+$/.test(id) && profile.transport && (profile.policy ?? 'open') === 'open')
    .map(([id]) => ({ id }));
  fs.mkdirSync(parent, { mode: 0o700, recursive: true });
  if (fs.realpathSync.native(parent) !== parent) throw Error('res device status broker parent must not be a symlink');
  const directory = fs.mkdtempSync(path.join(parent, 'device-status-'));
  Object.assign(env, { RES_QUERY_SCRATCH: directory, TMPDIR: directory });
  let timer, closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const device of devices) {
      device.child?.kill();
      if (device.fd !== undefined) fs.closeSync(device.fd);
      device.fd = undefined;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  };
  try {
    for (const device of devices) device.pipe = path.join(directory, device.id);
    if (devices.length) execFileSync('/usr/bin/mkfifo', ['-m', '600', ...devices.map(device => device.pipe)], { timeout: 5000 });
    timer = setInterval(() => {
      for (const device of devices) {
        if (device.fd !== undefined || Date.now() < (device.next ?? 0)) continue;
        try { device.fd = fs.openSync(device.pipe, O_WRONLY | O_NONBLOCK | O_NOFOLLOW); }
        catch { continue; } // ENXIO: no request. Other failures also cannot trigger a host probe.
        if (!fs.fstatSync(device.fd).isFIFO()) {
          fs.closeSync(device.fd);
          device.fd = undefined;
          continue;
        }
        device.child = execFile(res, ['device-status-link', device.id], { cwd: directory, env, timeout: 30_000, maxBuffer: 1024 }, (error, stdout) => {
          if (closed) return;
          const link = stdout.trim();
          const result = !error && /^[a-zA-Z][a-zA-Z0-9 _-]{0,79}$/.test(link) ? link : 'UNVERIFIED (host device status probe failed)';
          try { fs.writeSync(device.fd, result + '\n'); } catch { /* Reader timed out or exited. */ }
          fs.closeSync(device.fd);
          device.fd = undefined;
          device.child = undefined;
          device.next = Date.now() + 1000;
        });
      }
    }, 100).unref();
  } catch (error) {
    close();
    throw error;
  }
  return { directory, close };
}
