import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export function fail(kind, message, details) {
  throw Object.assign(new Error(message), { kind, details });
}

export function secondsArg(value, fallback) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) >= 7200) {
    fail('USAGE', '--seconds must be an integer from 1 to 7199 (within the live lease)');
  }
  return Number(value);
}

export function requireBundle(bundle) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,253}\.[A-Za-z0-9_-]+$/.test(bundle ?? '')) {
    fail('USAGE', 'this verb requires a valid --bundle');
  }
  return bundle;
}

export function outputPath(out, extensions = []) {
  if (!out || (extensions.length && !extensions.includes(path.extname(out)))) {
    fail('USAGE', `--out must name a new ${extensions.join(' or ') || 'output'} path`);
  }
  const file = path.resolve(out);
  if (!fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() || fs.lstatSync(file, { throwIfNoEntry: false })) {
    fail('USAGE', 'output parent must exist and the output path must not exist');
  }
  return file;
}

export function commandOutput(result, label) {
  if (result.timedOut || result.code !== 0) {
    fail(result.timedOut ? 'TIMEOUT' : 'BACKEND_FAILED', `${label} ${result.timedOut ? 'timed out' : `failed (exit ${result.code})`}`);
  }
  return result.stdout.toString();
}

export async function artifact(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !stat.size) fail('INVALID_ARTIFACT', 'expected a nonempty artifact');
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return { path: file, bytes: stat.size, sha256: hash.digest('hex') };
}

export function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

export function requireTime(checkLease, milliseconds) {
  if (checkLease().deadline - Date.now() < milliseconds) fail('LEASE_EXPIRED', 'live lease cannot cover this operation and cleanup');
}

export function iosApps(pmd, bundle) {
  return pmd(['apps', 'query', bundle]).then(result => {
    const text = commandOutput(result, 'iOS bundle lookup');
    try { return JSON.parse(text)[bundle]; }
    catch { fail('BACKEND_FAILED', 'iOS bundle lookup did not return JSON'); }
  });
}

export async function removeRemote(adb, file) {
  try {
    commandOutput(await adb(['shell', 'rm', '-f', file]), 'remote output removal');
    commandOutput(await adb(['shell', 'test', '!', '-e', file]), 'remote output absence readback');
    return true;
  } catch { return false; }
}
