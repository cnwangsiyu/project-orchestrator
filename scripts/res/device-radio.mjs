import fs from 'node:fs';
import path from 'node:path';
import { isMain } from '../lib/is-main.mjs';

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

export function radioMismatch(expected, observed, { unavailable = [] } = {}) {
  const fields = Object.entries(expected).filter(([field, value]) => typeof observed?.[field] === 'boolean'
    && observed[field] !== value).map(([field, value]) => ({
    field, expected: value, observed: observed[field],
    manual: `${label[field]}: set to ${switchValue(value)} in Settings and reread the switch`,
    ...(unavailable.includes(field) && { backend: 'manual readback or change required' }),
  }));
  if (!fields.length) return undefined;
  return { kind: 'RADIO_BASELINE_MISMATCH', fields,
    message: fields.map(row => `${label[row.field]} observed ${switchValue(row.observed)}, expected ${switchValue(row.expected)} (${row.manual})`).join('; ') };
}

export function radioUnverified(fields) {
  if (!fields.length) return;
  return { kind: 'RADIO_UNVERIFIED', fields,
    message: `no readback for ${fields.map(field => label[field]).join(', ')}; use safe-state --observe, or --manual-readback on profiles without an observation backend` };
}

// One open restore entry per setting of a device, project and task. The oldest
// plan holds the true original: a later one may have seen our own change.
export function mergeRestore(pending, row) {
  const plannedRestore = { ...row.plannedRestore };
  let since = row.at, replaced = 0;
  for (const older of [...pending]) {
    if (older.project !== row.project || older.task !== row.task) continue;
    const shared = Object.keys(older.plannedRestore).filter(field => Object.hasOwn(row.plannedRestore, field));
    if (!shared.length) continue;
    for (const field of shared) plannedRestore[field] = older.plannedRestore[field];
    since = [since, older.since ?? older.at].filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
    replaced += 1 + (older.replaced ?? 0);
  }
  return { ...row, plannedRestore, ...(replaced && { since, replaced }) };
}

// Include the directory's creation time so a same-second re-take is a new lease.
export const radioLeaseInstance = hold => `${hold.ino}:${hold.birthtimeNs}`;
export const radioAgeSeconds = at => Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000));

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
    const unverified = new Map();
    const returnedLeases = new Set();
    const { rows, limited } = read();
    const fieldView = entries => ({
      fields: Object.fromEntries(entries.map(([field, { value }]) => [field, value])),
      fieldObservedAt: Object.fromEntries(entries.map(([field, { observedAt }]) => [field, observedAt])),
    });
    for (const row of rows) {
      if (row.event === 'radio-change-intent' && typeof row.change === 'string' && row.plannedRestore
          && Object.keys(row.plannedRestore).length) {
        const merged = mergeRestore(pending.values(), row);
        for (const [change, older] of pending) {
          if (older.project !== row.project || older.task !== row.task) continue;
          const rest = Object.entries(older.plannedRestore).filter(([field]) => !Object.hasOwn(row.plannedRestore, field));
          if (!rest.length) pending.delete(change);
          else if (rest.length < Object.keys(older.plannedRestore).length) {
            pending.set(change, { ...older, plannedRestore: Object.fromEntries(rest) });
          }
        }
        pending.set(row.change, merged);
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
          const evidence = { value, observedAt: row.observedAt, leaseGeneration: row.leaseGeneration,
            source: row.source, owner: row.owner, reason: row.reason };
          if (row.source === 'manual') fieldEvidence.delete(field);
          else fieldEvidence.set(field, evidence);
          baselineEvidence.set(field, evidence);
          if (Date.parse(unverified.get(field)?.at) <= validAfter) unverified.delete(field);
          const intent = intentTargets.get(field);
          if (intent && (intent.value !== value || intent.row.leaseGeneration !== row.leaseGeneration)) intentTargets.delete(field);
        }
        for (const [change, item] of pending) {
          if (Object.entries(item.plannedRestore).every(([field, value]) => typeof value === 'boolean' && observed[field] === value)) {
            pending.delete(change);
          }
        }
        // Manual switch readings can clear hand-back flags, never trust evidence.
        if (row.source === 'manual') continue;
        let network = fieldView([...fieldEvidence]);
        let reason = trustNetworkBlock(network.fields);
        let leaseGeneration = row.leaseGeneration;
        if (!reason) {
          // Missing fields are not a positive readback. Preserve explicit no-path
          // evidence even when a partial readback clears a different offline cause.
          const reachability = baselineEvidence.get('networkReachable');
          const retained = Object.entries(offline?.fields ?? {}).map(([field, value]) =>
            [field, { value, observedAt: offline.fieldObservedAt[field] }]);
          if (reachability?.value === false) retained.push(['networkReachable', reachability]);
          network = fieldView([...retained, ...fieldEvidence]);
          reason = trustNetworkBlock(network.fields);
          leaseGeneration = offline?.leaseGeneration ?? reachability?.leaseGeneration;
        }
        if (reason) {
          const { fields, fieldObservedAt } = network;
          const observedAt = fields.airplane === true ? fieldObservedAt.airplane
            : fields.networkReachable === false ? fieldObservedAt.networkReachable
            : [fieldObservedAt.cellular, fields.wifi === false ? fieldObservedAt.wifi : fieldObservedAt.wifiConnected]
              .reduce((a, b) => Date.parse(a) <= Date.parse(b) ? a : b);
          offline = { ...network, leaseGeneration, observedAt, reason };
        } else offline = undefined;
      } else if (row.event === 'radio-unverified' && Array.isArray(row.note?.fields)) {
        for (const field of row.note.fields) if (radioFields.includes(field)) unverified.set(field, row);
      } else if (row.event === 'radio-unverified-retired') {
        for (const [field, note] of unverified) if (note.leaseInstance !== row.leaseInstance) unverified.delete(field);
      } else if (row.event === 'radio-baseline-mismatch') {
        if (row.phase === 'return') {
          if (typeof row.leaseInstance === 'string') returnedLeases.add(row.leaseInstance);
        } else if (Array.isArray(row.warning?.fields) && Number.isFinite(Date.parse(row.observedAt))) {
          // The observation may be outside the journal tail. Old UNVERIFIED
          // audit rows never count as evidence, even if nothing else remains.
          for (const detail of row.warning.fields) {
            const field = detail?.field;
            if (!radioFields.includes(field) || typeof detail.observed !== 'boolean'
                || Date.parse(baselineEvidence.get(field)?.observedAt) > Date.parse(row.observedAt)) continue;
            baselineEvidence.set(field, { value: detail.observed, observedAt: row.observedAt, leaseGeneration: row.leaseGeneration });
          }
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
      offline, explainingIntent, validAfter, limited, unverified, returnedLeases, pending: [...pending.values()] };
  }
  return { append, state, observe(raw, source, observedAt, reason) {
    const fields = radioEvidence(raw);
    append({ event: 'radio-observation', source, observedAt, fields, ...(reason && { reason }) });
    return fields;
  } };
}

export function radioObservationLine(observation) {
  const switches = radioFields.filter(field => Object.hasOwn(observation.fields, field))
    .map(field => `${label[field]}=${switchValue(observation.fields[field])}`);
  const network = observation.fields.networkReachable;
  if (typeof network === 'boolean') switches.push(`network path ${network ? 'available' : 'unavailable'}`);
  if (typeof observation.fields.wifiConnected === 'boolean') switches.push(`Wi-Fi ${observation.fields.wifiConnected ? 'connected' : 'disconnected'}`);
  const source = observation.source === 'manual' ? `; source manual by ${observation.owner}: ${JSON.stringify(observation.reason)}` : '';
  return `${observation.device}: last known radios (${observation.ageSeconds}s ago, ${observation.observedAt}): ${switches.join(', ')}${source}`;
}

export function radioView({ latest, baselineEvidence, pending, limited, unverified }, expected) {
  const warnings = [];
  const observed = Object.fromEntries([...baselineEvidence].map(([field, { value }]) => [field, value]));
  const warning = radioMismatch(expected, observed);
  if (warning) {
    for (const detail of warning.fields) {
      const { observedAt, leaseGeneration } = baselineEvidence.get(detail.field);
      Object.assign(detail, { observedAt, ageSeconds: radioAgeSeconds(observedAt), leaseGeneration });
    }
    warnings.push(warning);
  }
  const note = radioUnverified(Object.keys(expected).filter(field => unverified.has(field)));
  if (note) warnings.push(note);
  if (limited) warnings.push({ kind: 'RADIO_JOURNAL_UNVERIFIED', message: 'older journal history is outside the read limit; only retained readbacks and intents are shown' });
  const observation = latest && { ...latest, ageSeconds: radioAgeSeconds(latest.observedAt) };
  if (observation) observation.message = radioObservationLine(observation);
  return { expected, ...(observation && { observation }),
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
    try {
      // Return receives the locked hold directory on fd 9, even if a parallel
      // return has already unlinked it. A take reads the newly published hold.
      const leaseInstance = verb === 'return' ? radioLeaseInstance(fs.fstatSync(9, { bigint: true }))
        : verb === 'take' ? radioLeaseInstance(fs.lstatSync(path.join(root, 'locks', `${device}.d`), { bigint: true })) : undefined;
      const journal = radioJournal(root, device, { owner, project, task, leaseStart: start && Number(start), leaseInstance });
      const state = journal.state();
      if (verb === 'take') {
        const expired = [...state.unverified].filter(([, note]) => note.leaseInstance !== leaseInstance);
        if (expired.length) {
          journal.append({ event: 'radio-unverified-retired' });
          for (const [field] of expired) state.unverified.delete(field);
        }
      }
      const { warnings, pending, observation } = radioView(state, radioBaseline(profile));
      if (observation) console.error(`res: ${observation.message}`);
      for (const warning of warnings ?? []) {
        const age = warning.kind === 'RADIO_BASELINE_MISMATCH'
          ? warning.fields.map(field => `${label[field.field]} ${field.ageSeconds}s ago`).join(', ') : '';
        console.error(`res: ${device}: ${warning.kind}: ${warning.message}${age ? ` (last known: ${age})` : ''}`);
        if (verb === 'return' && warning.kind === 'RADIO_BASELINE_MISMATCH' && !state.returnedLeases.has(leaseInstance)) {
          const newest = warning.fields.reduce((a, b) => Date.parse(b.observedAt) > Date.parse(a.observedAt) ? b : a);
          journal.append({ event: 'radio-baseline-mismatch', phase: 'return',
            leaseOwner, observedAt: newest.observedAt, observedLeaseGeneration: newest.leaseGeneration,
            observed: Object.fromEntries(warning.fields.map(field => [field.field, field.observed])), warning });
        }
      }
      for (const change of pending) {
        const restore = Object.entries(change.plannedRestore).map(([field, value]) => `${label[field]}=${switchValue(value)}`).join(', ');
        console.error(`res: ${device}: radio restore pending since ${change.since ?? change.at} (${change.owner}, ${change.project}/${change.task}): ${change.reason}; restore ${restore}`);
      }
    } catch {
      console.error(`res: ${device}: RADIO_JOURNAL_UNVERIFIED: radio baseline journal unavailable`);
    }
  }
}

if (isMain(import.meta.url)) {
  try { cli(); } catch { process.exitCode = 1; }
}
