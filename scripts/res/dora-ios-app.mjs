import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { command, need } from './dora-common.mjs';

const maxIpaBytes = 1024 * 1024;
const bundlePattern = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isBundle = value => typeof value === 'string' && bundlePattern.test(value);

function field(row, names) {
  const values = names.filter(name => Object.hasOwn(row, name)).map(name => row[name]);
  need(values.every(value => value === values[0]), 'BDC app readback contains conflicting fields');
  return values[0];
}
const bundleId = row => field(row, ['CFBundleIdentifier', 'BundleID', 'BundleId', 'bundleId', 'bundleIdentifier', 'bundle_id']);

export function inventoryContains(data, bundle) {
  if (object(data) && Object.keys(data).length === 1 && Array.isArray(data.apps)) data = data.apps;
  let ids;
  if (Array.isArray(data)) {
    ids = data.map(row => object(row) ? bundleId(row) : row);
  } else if (object(data) && Object.keys(data).length > 0) {
    ids = Object.entries(data).map(([id, row]) => {
      need(object(row) && (bundleId(row) === undefined || bundleId(row) === id), 'BDC app inventory is unverified');
      return id;
    });
  }
  need(ids?.every(isBundle) && new Set(ids).size === ids.length, 'BDC app inventory is unverified');
  return ids.includes(bundle);
}

export function verifyApp(data, fixture) {
  if (object(data) && Object.keys(data).length === 1 && object(data[fixture.bundle])) {
    data = { CFBundleIdentifier: fixture.bundle, ...data[fixture.bundle] };
  }
  need(object(data) && bundleId(data) === fixture.bundle, 'BDC did not verify the installed bundle');
  const name = field(data, ['CFBundleDisplayName', 'displayName', 'name']) ?? data.CFBundleName;
  const version = field(data, ['CFBundleShortVersionString', 'shortVersionString', 'version']);
  const build = field(data, ['CFBundleVersion', 'bundleVersion', 'buildVersion', 'build']);
  need(name === fixture.name && version === fixture.version
    && (typeof build === 'string' || Number.isSafeInteger(build)) && String(build) === fixture.build,
    'BDC did not verify the installed fixture name, version and build');
  const signer = {};
  const team = data.TeamIdentifier ?? data.teamIdentifier;
  const fingerprint = data.SignerSHA256 ?? data.signerSha256;
  const type = data.SigningType ?? data.signingType;
  if (typeof team === 'string' && /^[A-Z0-9]{10}$/.test(team)) signer.team = team;
  if (typeof fingerprint === 'string' && /^[a-f0-9]{64}$/i.test(fingerprint)) signer.sha256 = fingerprint;
  if (['Development', 'Enterprise', 'Distribution', 'Ad Hoc', 'App Store'].includes(type)) signer.type = type;
  return { bundle: fixture.bundle, name, version, build: String(build), ...(Object.keys(signer).length && { signer }) };
}

export function foregroundIs(data, bundle, record = () => {}) {
  const lines = typeof data === 'string' ? data.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
  const ids = new Set();
  let commandError = false;
  const collect = row => {
    if (object(row) && Object.hasOwn(row, 'code')) {
      if (row.code !== 0) { commandError = true; return; }
      row = row.data;
    }
    const id = object(row) ? bundleId(row) : row;
    if (isBundle(id)) ids.add(id);
  };
  if (lines.length <= 32) {
    if (typeof data !== 'string') collect(data);
    for (const line of lines) {
      try { collect(JSON.parse(line)); continue; } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      const match = /^(?:bundle(?:id|identifier)|current app(?: bundle id)?)\s*[:=]\s*(\S+)$/i.exec(line);
      collect(match?.[1] ?? line);
    }
  }
  record({ shape: Array.isArray(data) ? 'array' : typeof data, lines: lines.length, bundleMatches: ids.size, commandError });
  need(!commandError && ids.size === 1, 'BDC foreground readback is unverified');
  return ids.has(bundle);
}

export function readTrialIpa(ipa, pin) {
  need(path.isAbsolute(ipa) && path.extname(ipa) === '.ipa' && fs.realpathSync(ipa) === ipa,
    'Dora iOS trial IPA must be a canonical file path');
  const fd = fs.openSync(ipa, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    need(stat.isFile() && stat.size > 0 && stat.size <= maxIpaBytes, 'Dora iOS trial IPA is not a bounded file');
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const exact = bytes.subarray(0, size);
    need(size === stat.size && createHash('sha256').update(exact).digest('hex') === pin,
      'Dora iOS trial IPA differs from the card-pinned input');
    return exact;
  } finally { fs.closeSync(fd); }
}

export async function guardDoraIosApp(root, serial, fixture) {
  // The transient profile has no persistent app claim. As on Dora Android,
  // veto any conflicting registry claim and prove ownership within the run.
  const helper = fileURLToPath(new URL('./device-apps.mjs', import.meta.url));
  for (const device of ['dora-ios', serial]) {
    const result = await command(process.execPath, [helper, 'check', root, device, fixture.bundle, fixture.project], 'Dora iOS device-app guard');
    need(result.code === 5 && result.output.toString().trim() === 'UNREGISTERED',
      'Dora iOS device-app guard refused; check app ownership before proceeding');
  }
}
