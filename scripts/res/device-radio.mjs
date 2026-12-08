import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { profiles } from './device-host.mjs';

export const radioFields = ['airplane', 'wifi', 'bluetooth', 'cellular'];
const observationFields = [...radioFields, 'wifiConnected', 'networkReachable'];
const freshnessMs = 60_000;
const UNKNOWN = 'UNVERIFIED';
const label = { airplane: 'Airplane Mode', wifi: 'Wi-Fi', bluetooth: 'Bluetooth', cellular: 'Cellular Data' };
const switchValue = value => value === true ? 'ON' : value === false ? 'OFF' : UNKNOWN;
const booleans = (fields, values) => Object.fromEntries(fields.filter(field => typeof values?.[field] === 'boolean')
  .map(field => [field, values[field]]));
export const radioEvidence = raw => booleans(observationFields, raw);

export function radioBaseline(profile) {
  return booleans(radioFields, profile?.radioBaseline);
}

export function radioMismatch(expected, observed, { requireVerified = false, unavailable = [] } = {}) {
  const fields = Object.entries(expected).filter(([field, value]) => typeof observed?.[field] === 'boolean'
    ? observed[field] !== value : requireVerified).map(([field, value]) => ({
    field, expected: value, observed: observed?.[field] ?? UNKNOWN,
    manual: `${label[field]}: set to ${switchValue(value)} in Settings and reread the switch`,
    ...(unavailable.includes(field) && { backend: 'manual readback or change required' }),
  }));
  if (!fields.length) return undefined;
  return { kind: 'RADIO_BASELINE_MISMATCH', fields,
    message: fields.map(row => `${label[row.field]} observed ${switchValue(row.observed)}, expected ${switchValue(row.expected)} (${row.manual})`).join('; ') };
}

export function trustNetworkBlock(fields) {
  if (fields?.airplane === true) return 'Airplane Mode is ON';
  if (fields?.networkReachable === false) return 'the phone reports no network path';
  if (fields?.networkReachable === true) return;
  if (fields?.cellular === false && (fields?.wifi === false || fields?.wifiConnected === false)) {
    return 'Wi-Fi is off or disconnected and Cellular Data is OFF';
  }
}

export function radioJournal(root, device, actor = {}) {
  const file = path.join(root, 'notes', `${device}.radio.jsonl`);
  function read() {
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    try {
      if (!fs.fstatSync(fd).isFile()) throw Error('expected a regular radio journal');
      return fs.readFileSync(fd, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    } finally { fs.closeSync(fd); }
  }
  function append(event) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    try {
      if (!fs.fstatSync(fd).isFile()) throw Error('expected a regular radio journal');
      fs.appendFileSync(fd, JSON.stringify({ at: new Date().toISOString(), device, ...actor, ...event }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function state() {
    let latest, validAfter = 0;
    const pending = new Map();
    const fieldEvidence = new Map();
    for (const row of read()) {
      if (row.event === 'radio-change-intent') {
        pending.set(row.change, row);
        validAfter = Math.max(validAfter, Date.parse(row.at));
        fieldEvidence.clear();
        latest = undefined; // A failed or interrupted write must not leave a stale usable observation.
      } else if (row.event === 'radio-observation' && Date.parse(row.observedAt) >= validAfter) {
        validAfter = Date.parse(row.observedAt);
        if (latest?.leaseGeneration !== row.leaseGeneration) fieldEvidence.clear();
        latest = row;
        for (const [field, value] of Object.entries(row.fields)) fieldEvidence.set(field, { value, at: row.observedAt });
        for (const [change, item] of pending) {
          if (Object.entries(item.plannedRestore).every(([field, value]) => typeof value === 'boolean' && row.fields[field] === value)) {
            pending.delete(change);
          }
        }
      }
    }
    const now = Date.now();
    const age = now - Date.parse(latest?.observedAt);
    const fresh = [...fieldEvidence].filter(([, { at }]) => now - Date.parse(at) >= 0 && now - Date.parse(at) <= freshnessMs);
    return { ...(age >= 0 && age <= freshnessMs && { latest: { ...latest,
      fields: Object.fromEntries(fresh.map(([field, { value }]) => [field, value])),
      fieldObservedAt: Object.fromEntries(fresh.map(([field, { at }]) => [field, at])),
    } }), validAfter, pending: [...pending.values()] };
  }
  return { append, state, observe(raw, source, observedAt) {
    const fields = radioEvidence(raw);
    append({ event: 'radio-observation', source, observedAt, fields });
    return fields;
  } };
}

export function radioView(journal, expected) {
  const { latest, pending } = journal.state();
  const warning = radioMismatch(expected, latest?.fields);
  return { expected, ...(latest && { observation: latest }), ...(warning && { warnings: [warning] }), pending };
}

// res take/status/return use the journal only; they do not access device radios.
function cli() {
  const [verb, root, ...args] = process.argv.slice(2);
  const [id, owner, project, task, start, leaseOwner] = args;
  for (const device of verb === 'status' ? args : [id]) {
    const profile = profiles[device];
    if (!profile || !Object.hasOwn(profiles, device) || profile.policy === 'never') continue;
    const journal = radioJournal(root, device, { owner, project, task, leaseStart: start && Number(start) });
    const { warnings, pending, observation } = radioView(journal, radioBaseline(profile));
    for (const warning of warnings ?? []) {
      console.error(`res: ${device}: ${warning.kind}: ${warning.message} (observed ${observation.observedAt})`);
      if (verb === 'return') journal.append({ event: 'radio-baseline-mismatch', phase: 'return',
        leaseOwner, observedAt: observation.observedAt, observedLeaseGeneration: observation.leaseGeneration,
        observed: observation.fields, warning });
    }
    for (const change of pending) {
      const restore = Object.entries(change.plannedRestore).map(([field, value]) => `${label[field]}=${switchValue(value)}`).join(', ');
      console.error(`res: ${device}: radio restore pending since ${change.at} (${change.owner}, ${change.project}/${change.task}): ${change.reason}; restore ${restore}`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { cli(); } catch { process.exitCode = 1; }
}
