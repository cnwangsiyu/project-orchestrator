// Read-only observations of the shared res contract, never a second semaphore.
import fs from 'node:fs';
import path from 'node:path';
import { GIB, SHARED, safeHolder, safeId, unsafeFile, category, classifyPurpose, commandName } from './resource-data.mjs';

export const RES_CONTRACT_VERSION = (() => {
  try { return fs.readFileSync(new URL('../../references/res-contract.md', import.meta.url), 'utf8').match(/^# Shared res contract \(v([^,]+),/m)?.[1] ?? 'UNKNOWN'; }
  catch { return 'UNKNOWN'; }
})();

// The numbered baseline is only for archived or pre-activation observations.
export const BASE_HEAVY_IDS = ['heavy-build', 'heavy-lane-1', 'heavy-lane-2'];
export const HEAVY_IDS = BASE_HEAVY_IDS;
export const ALL_HEAVY_IDS = [...BASE_HEAVY_IDS, 'heavy-lane-3'];
export const isHeavyId = (id) => /^heavy-(?:build(?:-[1-9][0-9]*)?|lane-[1-9][0-9]*)$/.test(id);
export const heavyLoadLimit = (lanes) => Number.isSafeInteger(lanes) && lanes >= 0 ? Math.min(20, 12 + 8 * lanes) : null;
// Prefer contract fields, retaining compatibility with previously persisted samples.
export const heavyCheckLimit = (gate) => {
  const value = gate?.limit ?? gate?.loadGate;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
};
export const heavyCheckLanes = (gate) => {
  const value = gate?.lanes_held ?? gate?.lanesHeld;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};
export function laneAdmission(snapshot, caller = {}, limits = { empty: 12, one: 20 }) {
  const unknown = () => ({ state: 'UNKNOWN', otherLanes: null, loadGate: null, reason: 'lane/PID identity incomplete; never assume the higher gate' });
  if (!snapshot?.complete || snapshot.dynamic) return unknown();
  let otherLanes = 0; const availableLanes = [];
  const laneIds = snapshot.locks.filter((l) => /^heavy-lane-[123]$/.test(l.id)).map((l) => l.id);
  if (!['heavy-lane-1', 'heavy-lane-2'].every((id) => laneIds.includes(id))) return unknown();
  for (const id of laneIds) {
    const lock = snapshot.locks.find((row) => row.id === id);
    if (!lock) return unknown();
    if (lock.state === 'FREE' || lock.stale === true || lock.state === 'STALE') { availableLanes.push(id); continue; }
    const own = Number.isSafeInteger(caller.pid) && caller.pid > 0 && lock.local === true
      && lock.pidIdentity === 'observed' && lock.pid === caller.pid;
    if (own) { availableLanes.push(id); continue; }
    if (lock.state !== 'HELD' || lock.stale !== false || lock.local !== true || lock.pidIdentity !== 'observed') return unknown();
    otherLanes++;
  }
  const thirdLaneOnly = availableLanes.length === 1 && availableLanes[0] === 'heavy-lane-3';
  // Legacy observations know physical capacity, not lane-3 admission. Keep
  // them distinct from normal tuning, and respect an explicit controller closure.
  const capacity = availableLanes.length > 0 && (!thirdLaneOnly || snapshot.lane3 !== 'CLOSED');
  return { state: capacity ? 'KNOWN' : 'NO_CAPACITY', otherLanes,
    loadGate: capacity ? otherLanes === 0 ? limits.empty : limits.one : null,
    thirdLaneOnly, lane3: snapshot.lane3 ?? null,
    reason: 'approved normal entry policy (unchanged from v1.2); STALE and the caller\'s verified own locks excluded' };
}
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const minuteTime = (s) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s ?? '') && finite(Date.parse(s.replace(' ', 'T'))) ? Date.parse(s.replace(' ', 'T')) : null;
const identity = (s) => {
  const m = s.match(/^(.*?) \(([a-zA-Z0-9._-]+)(?:\/([a-zA-Z0-9._-]+))?\)$/);
  return { holder: safeHolder(m?.[1] ?? s), project: safeId(m?.[2]), task: safeId(m?.[3]) };
};

export function parseHeavyStatus(text, expected = /^Dynamic local claims:$/m.test(text) ? [] : BASE_HEAVY_IDS) {
  const locks = [], errors = [], seen = new Set();
  for (const line of String(text).split('\n')) {
    if (!isHeavyId(line.split(/\s/, 1)[0])) continue;
    const m = line.match(/^(\S+)\s+slot\s+\S+\s+\S+\s+(.*)$/);
    if (!m || seen.has(m[1])) { errors.push('invalid/duplicate heavy status row (content omitted)'); continue; }
    const [, id, rest] = m, freeRow = /^FREE(?:\s|$)/.test(rest), heldRow = rest.match(/^(.*?)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?:\s|$)/);
    if (!freeRow && !heldRow) { errors.push('unparseable heavy holder/start (content omitted)'); continue; }
    const who = freeRow ? 'FREE' : heldRow[1]; seen.add(id);
    const stalePrefix = /^STALE(?:\?\(short-lived pid\))? /;
    const stale = stalePrefix.test(who), free = who === 'FREE';
    const since = heldRow?.[2] ?? null;
    locks.push({ id, state: free ? 'FREE' : stale ? 'STALE' : 'HELD', stale: free ? false : stale ? true : null,
      ...(free ? { holder: null, project: null, task: null } : identity(who.replace(stalePrefix, ''))), since, startMs: null, pid: null, host: null });
  }
  for (const id of expected) if (!seen.has(id)) errors.push(`${id}: status unavailable, not FREE`);
  return { locks, complete: !errors.length, errors, source: 'captured res status; no live invocation' };
}

export function parseHeavyCheck(text, exitCode = 0) {
  const unknown = (reason) => ({ state: 'UNKNOWN', authoritative: false, exitCode, error: reason,
    limit: null, lanes_held: null, loadGate: null, lanesHeld: null, lane3: null, memoryGateGiB: 16 });
  if (![0, 5].includes(exitCode)) return unknown('heavy-check metrics unavailable (output omitted)');
  const number = '(\\d+(?:\\.\\d+)?)';
  let source = String(text).trim(), loadGate = 12, lanesHeld = null;
  // Current controllers append cpu_summary diagnostics. Only remove that
  // documented suffix; the preceding verdict and exit code still have to agree.
  const metricText = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:e[+-]?\\d+)?';
  const cpuSummary = new RegExp(` \\(idle_cores=${metricText} requested_cores=${metricText} margin_cores=${metricText}(?: available_cores=${metricText} reserved_cores=${metricText} starting_cores=${metricText} admitted_builds=\\d+)?(?: holders=\\[[^\\r\\n]*\\])?\\)$`, 'i');
  const summary = source.match(cpuSummary)?.[0] ?? '';
  const cpu = Object.fromEntries(['idle_cores', 'requested_cores', 'margin_cores', 'available_cores', 'reserved_cores', 'starting_cores', 'admitted_builds'].flatMap(name => {
    const value = summary.match(new RegExp(`${name}=(${metricText})`))?.[1];
    return value != null && finite(Number(value)) ? [[name, Number(value)]] : [];
  }));
  source = source.replace(cpuSummary, '');
  const weighted = source.match(/^dynamic_gate=(OPEN|CLOSED) dynamic_reason=([a-z0-9-]+) dynamic_claims=(\d+) dynamic_reserved=(\S+) dynamic_memory_floor_gib=(\S+) dynamic_load5=(\S+) dynamic_available_gib=(\S+)(?: dynamic_pressure_level=(\S+))?$/);
  if (weighted) {
    const [, verdict, reason, claims, reservedText, floor, load, avail, pressure] = weighted;
    let reserved = null;
    try { const parsed = JSON.parse(reservedText); if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(n => finite(n) && n >= 0)) reserved = parsed; } catch {}
    const metric = (v) => v !== 'None' && finite(Number(v)) && Number(v) >= 0 ? Number(v) : null;
    // dynamic_claims is how many more claims fit (0 when closed). The holders list has one entry per claim held now.
    let held = null;
    try { const holders = JSON.parse(summary.match(/ holders=(\[.*\])\)$/)?.[1] ?? 'null'); if (Array.isArray(holders)) held = holders.length; } catch {}
    const dynamic = { state: verdict, reason, claims: Number(claims), held };
    const level = metric(pressure);
    const kernelPressureLevel = [1, 2, 4].includes(level) ? level : null;
    if ((verdict === 'OPEN' ? 0 : 5) !== exitCode) return unknown('heavy-check exit/state mismatch');
    return { ...unknown(), state: verdict === 'OPEN' ? 'OK' : 'OVERLOADED', authoritative: true, dynamic, kernelPressureLevel,
      load5: metric(load), availableBytes: metric(avail) === null ? null : metric(avail) * GIB,
      reserved, cpu, memoryGateGiB: metric(floor), availableBasis: 'weighted local headroom', controllerPolicy: 'dynamic-local' };
  }
  // An older weighted controller appended its verdict after the legacy reading.
  let dynamic = null;
  let reserved = null;
  const dynamicLine = source.match(/\ndynamic_gate=(OPEN|CLOSED) dynamic_reason=([a-z0-9-]+) dynamic_claims=(\d+) dynamic_reserved=(\S+) dynamic_memory_floor_gib=(None|\d+(?:\.\d+)?)$/);
  if (dynamicLine) {
    dynamic = { state: dynamicLine[1], reason: dynamicLine[2], claims: Number(dynamicLine[3]) };
    try { const parsed = JSON.parse(dynamicLine[4]); if (Array.isArray(parsed) && parsed.length === 3 && parsed.every(n => finite(n) && n >= 0)) reserved = parsed; } catch {}
    source = source.slice(0, dynamicLine.index);
  }
  let thresholds = null;
  if (source.startsWith('thresholds ')) {
    const header = source.match(/^thresholds source=(defaults|machine\.conf) LOAD_LIMIT=(\S+) LOAD_LIMIT_WITH_LANES=(\S+) MIN_AVAIL_GIB=(\S+) LANE3_LOAD=(\S+) LANE3_AVAIL_GIB=(\S+)\n/);
    if (!header) return unknown('invalid machine threshold header');
    const keys = ['LOAD_LIMIT', 'LOAD_LIMIT_WITH_LANES', 'MIN_AVAIL_GIB', 'LANE3_LOAD', 'LANE3_AVAIL_GIB'];
    thresholds = Object.fromEntries(keys.map((key, i) => [key, Number(header[i + 2])]));
    if (keys.some((key, i) => !/^\d+(?:\.\d+)?$/.test(header[i + 2]) || !finite(thresholds[key]) || thresholds[key] <= 0 || thresholds[key] > (key.endsWith('GIB') ? 65536 : 1024)) ||
      thresholds.LOAD_LIMIT_WITH_LANES < thresholds.LOAD_LIMIT || thresholds.LANE3_LOAD > thresholds.LOAD_LIMIT || thresholds.LANE3_AVAIL_GIB < thresholds.MIN_AVAIL_GIB) return unknown('invalid machine threshold ranges');
    if (header[1] === 'defaults' && keys.some((key, i) => thresholds[key] !== [12, 20, 16, 8, 32][i])) return unknown('invalid default threshold values');
    thresholds.source = header[1];
    source = source.slice(header[0].length);
  }
  const lane3Match = source.match(/ lane3=(OPEN|CLOSED)$/);
  const lane3 = lane3Match?.[1] ?? null;
  if (lane3Match) source = source.slice(0, lane3Match.index);
  const v12 = source.match(new RegExp(`^load1m=${number} limit=${number} lanes_held=(\\d+) (.*)$`));
  if (v12) {
    loadGate = +v12[2]; lanesHeld = +v12[3];
    const expectedLimit = thresholds ? lanesHeld === 0 ? thresholds.LOAD_LIMIT : thresholds.LOAD_LIMIT_WITH_LANES : heavyLoadLimit(lanesHeld);
    if (heavyLoadLimit(lanesHeld) === null || loadGate !== expectedLimit) return unknown('invalid lane/limit reading');
    source = `load1m=${v12[1]} ${v12[4]}`;
    const linuxV12 = source.match(new RegExp(`^load1m=${number} avail=${number}GiB headroom=${number} GiB gate=(OK|OVERLOADED)$`));
    if (linuxV12) {
      if (+linuxV12[2] !== +linuxV12[3]) return unknown('Linux available/headroom mismatch');
      source = `load1m=${linuxV12[1]} headroom=${linuxV12[2]} GiB gate=${linuxV12[4]}`;
    }
  }
  const darwin = source.match(new RegExp(`^load1m=${number} avail=${number}GiB \\((memorystatus \\d+%|memorystatus unavailable; pages fallback)\\) pages_headroom=${number}GiB swap_used=${number}GiB gate=(OK|OVERLOADED)$`));
  const linux = source.match(new RegExp(`^load1m=${number} headroom=${number} GiB gate=(OK|OVERLOADED)$`));
  if (!darwin && !linux) return unknown('unparseable heavy-check reading (output omitted)');
  const m = darwin ?? linux, legacyState = darwin ? m[6] : m[3];
  const state = dynamic?.state === 'CLOSED' ? 'OVERLOADED' : legacyState;
  if (!(darwin ? [m[1], m[2], m[4], m[5]] : [m[1], m[2]]).every((v) => finite(+v))) return unknown('non-finite heavy-check metrics');
  if ((state === 'OK' ? 0 : 5) !== exitCode) return unknown('heavy-check exit/state mismatch');
  const level = darwin?.[3].match(/memorystatus (\d+)%/)?.[1];
  if (level !== undefined && +level > 100) return unknown('invalid memorystatus percentage');
  return { state, authoritative: true, exitCode, load1m: +m[1], availableBytes: +m[2] * GIB,
    ...(dynamic ? { reserved, cpu } : {}), availableBasis: darwin ? level !== undefined ? 'memorystatus-level' : 'pages-fallback (sysctl explicitly missing)' : 'Linux MemAvailable',
    memorystatusPct: level === undefined ? null : +level, pageHeadroomBytes: darwin ? +m[4] * GIB : null,
    swapUsedBytes: darwin ? +m[5] * GIB : null, limit: loadGate, lanes_held: lanesHeld,
    loadGate, lanesHeld, lane3, ...(dynamic ? { legacyState, dynamic } : {}), memoryGateGiB: thresholds?.MIN_AVAIL_GIB ?? 16, thresholds,
    controllerPolicy: thresholds && v12 ? 'v1.6-machine-gates' : lane3 && v12 ? 'v1.3-lane-aware' : v12 ? 'v1.2-lane-aware' : 'legacy-fixed-12',
    note: 'Controller state is authoritative; printed load/memory readings are rounded to 0.01, so do not recompute boundary verdicts.' };
}

export function lockSnapshot(leases, rows, { host, psStartedAt, now, processComplete }) {
  const pids = new Map(rows.map((p) => [p.pid, p]));
  const dynamic = leases.dynamic === true;
  const registered = dynamic ? [] : [...BASE_HEAVY_IDS, ...ALL_HEAVY_IDS.filter(id => leases.registered?.includes(id) || leases.held.some(l => l.id === id))];
  const ids = [...new Set([...registered, ...leases.held.map(l => l.id).filter(isHeavyId)])];
  const complete = leases.complete === true && registered.every((id) => leases.registered?.includes(id));
  const locks = ids.map((id) => {
    const held = leases.held.find((l) => l.id === id);
    if (!held) return { id, state: complete ? 'FREE' : 'UNKNOWN', stale: complete ? false : null };
    const local = held.host === host && held.pid > 0;
    const fresh = finite(held.startMs) && held.startMs <= psStartedAt;
    const alive = pids.has(held.pid), pidStart = Date.parse(pids.get(held.pid)?.started);
    const reused = alive && finite(pidStart) && finite(held.startMs) && pidStart > held.startMs + 1000;
    const stale = local && processComplete && !reused && (alive || fresh) ? !alive : null;
    return { ...held, state: stale === true ? 'STALE' : 'HELD', stale, local, pidIdentity: reused ? 'reused/unknown' : alive && local && fresh ? 'observed' : 'unknown',
      ageSeconds: finite(held.startMs) && held.startMs <= now ? (now - held.startMs) / 1000 : null,
      reclaimEligibleObserved: stale === true && now - held.startMs > 600000 };
  });
  return { complete, dynamic, source: 'read-only registry + lock info + PID snapshot; equivalent to status, no res status writes', locks,
    errors: [...leases.errors, ...(!complete ? ['heavy lock registry/metadata incomplete; missing holds are UNKNOWN'] : [])] };
}

export function readLockJournal(shared = SHARED, maxBytes = 128 * 1024) {
  let fd;
  try {
    const file = path.join(shared, 'log.tsv');
    if (unsafeFile(file) || fs.lstatSync(file).isSymbolicLink() || unsafeFile(fs.realpathSync(file))) throw Error('unsafe lock journal refused');
    fd = fs.openSync(file, 'r'); const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw Error('nonregular lock journal refused');
    const offset = Math.max(0, stat.size - maxBytes), buf = Buffer.alloc(Math.min(maxBytes, stat.size));
    const bytes = fs.readSync(fd, buf, 0, buf.length, offset);
    const events = [], errors = []; let cursor = 0;
    if (offset > 0) { const newline = buf.subarray(0, bytes).indexOf(10); cursor = newline < 0 ? bytes : newline + 1; }
    while (cursor < bytes) {
      const end = buf.indexOf(10, cursor); if (end < 0 || end >= bytes) break; // An append may still be writing its final row.
      const line = buf.subarray(cursor, end).toString('utf8'), fields = line.split('\t'), t = minuteTime(fields[0]);
      if (isHeavyId(fields[2]) && ['take', 'return', 'reclaim', 'extend'].includes(fields[1])) {
        if (t === null || fields.length < 5) errors.push('invalid heavy journal row (content omitted)');
        else events.push({ eventId: `${stat.dev}:${stat.ino}:${offset + cursor}`, t, precisionMs: 60000,
          action: fields[1], resource: fields[2], ...identity(fields[3]) });
      }
      cursor = end + 1;
    }
    return { events, complete: !errors.length, historyComplete: offset === 0, trailingPartial: cursor < bytes, errors,
      source: 'bounded read-only log.tsv tail; minute precision; wait starts/timeouts are not journaled' };
  } catch (e) { return { events: [], complete: false, historyComplete: false, errors: [`lock journal: ${e.code ?? e.message}; timing UNKNOWN`] }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// Tokenize transient ps commands only, discarding all options except approved lock identity fields.
function waitCommand(cmd) {
  const tokens = [...cmd.matchAll(/"([^"\n]*)"|'([^'\n]*)'|([^\s]+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  const i = tokens.findIndex((v) => path.basename(v) === 'res');
  if (i < 0 || i > 1) return null;
  const command = tokens[i + 1];
  if (!['wait', 'wait-build', 'wait-lane'].includes(command) ||
      (command === 'wait' && !ALL_HEAVY_IDS.includes(tokens[i + 2]))) return null;
  if (i === 1 && !/^(?:bash|sh|zsh)$/.test(path.basename(tokens[0]))) return null;
  const get = (key) => { const j = tokens.indexOf(key, i + (command === 'wait' ? 3 : 2)); return j < 0 ? null : tokens[j + 1]; };
  const pid = Number(get('--pid')), timeout = get('--timeout');
  return { resource: command === 'wait-build' ? 'heavy-build' : command === 'wait-lane' ? 'heavy-lane-any' : tokens[i + 2], holder: safeHolder(get('--by')), project: safeId(get('--project')), task: safeId(get('--task')),
    // Advisory enum only; the raw --for text is dropped here and never leaves this function.
    purposeClass: classifyPurpose(get('--for')),
    holderPid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    timeoutMinutes: /^\d+(?:\.\d+)?$/.test(timeout ?? '') && finite(+timeout) ? +timeout : null };
}

export function observeWaiters(rows, processes, now) {
  const out = [], seen = new Set(), byPid = new Map(rows.map((p) => [p.pid, p])), safe = new Map(processes.map((p) => [p.pid, p]));
  for (const p of rows) {
    const wait = waitCommand(p._command ?? ''); if (!wait) continue;
    let q = p; const ancestors = new Set([p.pid]); let nested = false;
    while (byPid.has(q.ppid) && !ancestors.has(q.ppid)) {
      q = byPid.get(q.ppid); ancestors.add(q.pid);
      if (waitCommand(q._command ?? '')?.resource === wait.resource) { nested = true; break; }
    }
    if (nested) continue;
    const id = safe.get(p.pid)?.id; if (!id || seen.has(id)) continue; seen.add(id);
    out.push({ ...wait, holderPid: wait.holderPid ?? p.ppid, id, pid: p.pid,
      startMs: finite(p.elapsedSeconds) && p.elapsedSeconds >= 0 ? now - p.elapsedSeconds * 1000 : null,
      source: 'observed res wait process elapsed time (~1s); waits wholly between samples are unknown' });
  }
  return out;
}

export function workload(p, rows) {
  const cmd = p._command ?? '', kind = category(cmd), exe = commandName(cmd);
  if (kind === 'xcodebuild') {
    if (/(?:^|\s)(?:-list|-showBuildSettings|-version|-showsdks|test-without-building)(?:\s|$)/.test(cmd)) return { class: 'exempt', reason: 'diagnostic/device-only xcode invocation' };
    return { class: /(?:^|\s)-exportArchive(?:\s|$)/.test(cmd) ? 'lane' : 'package', reason: 'xcode package/native build candidate; owner verifies full-package scope' };
  }
  if (kind === 'gradle' && /(?:^|\s)(?:[\w:-]*:)?(?:assemble|bundle)[\w-]*(?:\s|$)/i.test(cmd)) return { class: 'package', reason: 'Gradle assemble/bundle package candidate; verify native scope' };
  if (exe === 'ninja' || exe === 'cmake' && /(?:^|\s)--build(?:\s|$)/.test(cmd)) return { class: 'lane', reason: 'native build driver candidate; verify not a single-TU target' };
  if (kind === 'node-test' && p.elapsedSeconds >= 60 && rows.filter((q) => q.ppid === p.pid && ['node-test', 'native'].includes(category(q._command))).length >= 2) return { class: 'lane', reason: 'long multiprocess test candidate; verify sustained heavy scope' };
  return { class: 'unclassified', reason: 'single-TU/host unit tests are exempt; heaviness not established from executable alone' };
}

export function matchBuildLock(p, rows, snapshot, required) {
  if (!snapshot.complete) return { state: 'UNKNOWN', required, reason: 'lock metadata incomplete' };
  const byPid = new Map(rows.map((q) => [q.pid, q])), ancestors = new Set([p.pid]); let q = p;
  while (q.ppid > 1 && byPid.has(q.ppid) && !ancestors.has(q.ppid)) { q = byPid.get(q.ppid); ancestors.add(q.pid); }
  const candidates = snapshot.locks.filter((l) => required === 'build' ? /^heavy-build(?:-\d+)?$/.test(l.id) : l.id.startsWith('heavy-lane-'));
  const match = candidates.find((l) => l.local && l.stale === false && l.pidIdentity === 'observed' && ancestors.has(l.pid));
  if (match) return { state: 'MATCHED', required, resource: match.id, holder: match.holder, holderPid: match.pid, project: match.project, task: match.task };
  if (q.ppid > 1 || candidates.some((l) => l.state === 'UNKNOWN' || l.state === 'HELD' && (!l.local || l.stale === null || !l.pid || l.pidIdentity !== 'observed'))) return { state: 'UNKNOWN', required, reason: 'PID ancestry or legacy/remote holder unverified' };
  return { state: 'UNMATCHED', required, reason: 'no live local lock holder in build PID ancestry (not just same project/name)' };
}
