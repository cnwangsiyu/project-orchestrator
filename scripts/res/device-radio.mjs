import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const radioFields = ['airplane', 'wifi', 'bluetooth', 'cellular'];
const observationFields = [...radioFields, 'wifiConnected', 'networkReachable'];
const freshnessMs = 60_000;
const maxJournalBytes = 1024 * 1024;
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
    catch (error) { if (error.code === 'ENOENT') return { rows: [] }; throw error; }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw Error('expected a regular radio journal');
      const start = Math.max(0, stat.size - maxJournalBytes);
      const buf = Buffer.alloc(stat.size - start);
      const bytes = fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8', 0, bytes).split('\n');
      if (start) {
        const preceding = Buffer.alloc(1);
        if (!fs.readSync(fd, preceding, 0, 1, start - 1) || preceding[0] !== 10) lines.shift();
      }
      const rows = [];
      for (const line of lines) {
        try {
          const row = JSON.parse(line);
          if (row?.device === device && Number.isFinite(Date.parse(row.at))) rows.push(row);
        } catch { /* Ignore a corrupt or partially written row. */ }
      }
      return { rows, limited: start > 0 };
    } finally { fs.closeSync(fd); }
  }
  function append(event) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(file, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw Error('expected a regular radio journal');
      const last = Buffer.alloc(1);
      const separator = stat.size && fs.readSync(fd, last, 0, 1, stat.size - 1) && last[0] !== 10 ? '\n' : '';
      fs.appendFileSync(fd, separator + JSON.stringify({ at: new Date().toISOString(), device, ...actor, ...event }) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  }
  function state() {
    let latest, offline, observedLease, validAfter = 0;
    const pending = new Map();
    const intentTargets = new Map();
    const baselineEvidence = new Map();
    const fieldEvidence = new Map();
    const { rows, limited } = read();
    const fieldView = entries => ({
      fields: Object.fromEntries(entries.map(([field, { value }]) => [field, value])),
      fieldObservedAt: Object.fromEntries(entries.map(([field, { observedAt }]) => [field, observedAt])),
    });
    for (const row of rows) {
      if (row.event === 'radio-change-intent' && typeof row.change === 'string' && row.plannedRestore
          && Object.keys(row.plannedRestore).length) {
        pending.set(row.change, row);
        for (const field of Object.keys(row.plannedRestore)) intentTargets.delete(field);
        for (const [field, value] of Object.entries(booleans(radioFields, row.target))) intentTargets.set(field, { row, value });
        validAfter = Math.max(validAfter, Date.parse(row.at));
        // A write invalidates fresh trust evidence, not the last known baseline or offline warning.
        fieldEvidence.clear();
      } else if (row.event === 'radio-observation' && Date.parse(row.observedAt) >= validAfter) {
        validAfter = Date.parse(row.observedAt);
        if (observedLease !== row.leaseGeneration) fieldEvidence.clear();
        observedLease = row.leaseGeneration;
        const observed = radioEvidence(row.fields);
        if (Object.keys(observed).length) latest = { ...row, fields: observed };
        for (const [field, value] of Object.entries(observed)) {
          const evidence = { value, observedAt: row.observedAt, leaseGeneration: row.leaseGeneration };
          fieldEvidence.set(field, evidence);
          baselineEvidence.set(field, evidence);
          const intent = intentTargets.get(field);
          if (intent && (intent.value !== value || intent.row.leaseGeneration !== row.leaseGeneration)) intentTargets.delete(field);
        }
        const network = fieldView([...fieldEvidence]);
        const reason = trustNetworkBlock(network.fields);
        if (reason) offline = { ...row, ...network, reason };
        else if (offline && trustNetworkBlock({ ...offline.fields, ...observed }) !== offline.reason) offline = undefined;
        for (const [change, item] of pending) {
          if (Object.entries(item.plannedRestore).every(([field, value]) => typeof value === 'boolean' && observed[field] === value)) {
            pending.delete(change);
          }
        }
      } else if (row.event === 'radio-baseline-mismatch' && row.phase !== 'return' && Array.isArray(row.warning?.fields)
          && Number.isFinite(Date.parse(row.observedAt))) {
        // A failed restore can report UNVERIFIED. Do not let that erase a known mismatch.
        for (const detail of row.warning.fields) {
          const field = detail?.field;
          if (!radioFields.includes(field) || typeof detail.expected !== 'boolean'
              || !(typeof detail.observed === 'boolean' || detail.observed === UNKNOWN)) continue;
          const prior = baselineEvidence.get(field);
          if (Date.parse(prior?.observedAt) > Date.parse(row.observedAt)
              || (detail.observed === UNKNOWN && typeof prior?.value === 'boolean' && prior.value !== detail.expected)) continue;
          baselineEvidence.set(field, { value: detail.observed, observedAt: row.observedAt, leaseGeneration: row.leaseGeneration });
        }
      }
    }
    const now = Date.now();
    const fresh = [...fieldEvidence].filter(([, { observedAt }]) => {
      const age = now - Date.parse(observedAt);
      return age >= 0 && age <= freshnessMs;
    });
    const explainingIntent = offline && [...intentTargets].reverse().find(([field, { row, value }]) =>
      pending.has(row.change) && typeof row.reason === 'string' && row.reason.trim()
      && row.leaseGeneration === offline.leaseGeneration && Date.parse(offline.fieldObservedAt[field]) >= Date.parse(row.at)
      && offline.fields[field] === value && (offline.fields.airplane === true ? field === 'airplane' && value === true
        : ['wifi', 'cellular'].includes(field) && value === false))?.[1].row;
    return { latest, baselineEvidence, fresh: { leaseGeneration: observedLease, observedAt: latest?.observedAt, ...fieldView(fresh) },
      offline, explainingIntent, validAfter, limited, pending: [...pending.values()] };
  }
  return { append, state, observe(raw, source, observedAt) {
    const fields = radioEvidence(raw);
    append({ event: 'radio-observation', source, observedAt, fields });
    return fields;
  } };
}

const ageSeconds = at => Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000));

export function radioView(journal, expected) {
  const { latest, baselineEvidence, pending, limited } = journal.state();
  const warnings = [];
  const observed = Object.fromEntries([...baselineEvidence].map(([field, { value }]) => [field, value]));
  const tracked = Object.fromEntries(Object.entries(expected).filter(([field]) => baselineEvidence.has(field)));
  const warning = radioMismatch(tracked, observed, { requireVerified: true });
  if (warning) {
    for (const detail of warning.fields) {
      const { observedAt, leaseGeneration } = baselineEvidence.get(detail.field);
      Object.assign(detail, { observedAt, ageSeconds: ageSeconds(observedAt), leaseGeneration });
    }
    warnings.push(warning);
  }
  if (limited) warnings.push({ kind: 'RADIO_JOURNAL_UNVERIFIED', message: 'older journal history is outside the read limit; only retained readbacks and intents are shown' });
  return { expected, ...(latest && { observation: { ...latest, ageSeconds: ageSeconds(latest.observedAt) } }),
    ...(warnings.length && { warnings }), pending };
}

// res take/status/return use the journal only; they do not access device radios.
function cli() {
  const { devices: profiles } = JSON.parse(fs.readFileSync(new URL('../../references/device-profiles.json', import.meta.url)));
  const [verb, root, ...args] = process.argv.slice(2);
  const [id, owner, project, task, start, leaseOwner] = args;
  for (const device of verb === 'status' ? args : [id]) {
    const profile = profiles[device];
    if (!profile || !Object.hasOwn(profiles, device) || profile.policy === 'never') continue;
    const journal = radioJournal(root, device, { owner, project, task, leaseStart: start && Number(start) });
    const { warnings, pending, observation } = radioView(journal, radioBaseline(profile));
    if (observation) {
      const switches = radioFields.filter(field => Object.hasOwn(observation.fields, field))
        .map(field => `${label[field]}=${switchValue(observation.fields[field])}`);
      const network = observation.fields.networkReachable;
      if (typeof network === 'boolean') switches.push(`network path ${network ? 'available' : 'unavailable'}`);
      if (typeof observation.fields.wifiConnected === 'boolean') switches.push(`Wi-Fi ${observation.fields.wifiConnected ? 'connected' : 'disconnected'}`);
      console.error(`res: ${device}: last known radios (${observation.ageSeconds}s ago, ${observation.observedAt}): ${switches.join(', ')}`);
    }
    for (const warning of warnings ?? []) {
      const age = warning.fields?.map(field => `${label[field.field]} ${field.ageSeconds}s ago`).join(', ');
      console.error(`res: ${device}: ${warning.kind}: ${warning.message}${age ? ` (last known: ${age})` : ''}`);
      if (verb === 'return' && warning.kind === 'RADIO_BASELINE_MISMATCH') {
        const newest = warning.fields.reduce((a, b) => Date.parse(b.observedAt) > Date.parse(a.observedAt) ? b : a);
        journal.append({ event: 'radio-baseline-mismatch', phase: 'return',
          leaseOwner, observedAt: newest.observedAt, observedLeaseGeneration: newest.leaseGeneration,
          observed: Object.fromEntries(warning.fields.map(field => [field.field, field.observed])), warning });
      }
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
