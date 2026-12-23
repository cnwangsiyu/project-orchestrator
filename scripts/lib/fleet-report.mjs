import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sharedHostSamples } from './shared-host-samples.mjs';

const HOUR = 3600000, DAY = 24 * HOUR;
const round = n => Number.isFinite(n) ? +n.toFixed(2) : null;
export const remoteHost = description => description.match(/[A-Za-z0-9_.-]+@([A-Za-z0-9][A-Za-z0-9.-]*)/)?.[1].replace(/\.$/, '') ?? null;
const identity = holder => /^(.*) \(([^()]*)\)$/.exec(holder)?.[1] ?? holder;
const timestamp = value => Date.parse(value?.replace(' ', 'T'));

export function waitStats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = p => sorted.length ? round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return { count: sorted.length, p50Minutes: percentile(.5), p90Minutes: percentile(.9), maxMinutes: percentile(1) };
}

// Work hours are explicitly PST (UTC-08:00), including weekends, as requested.
function workHoursMs(start, end) {
  let result = 0;
  for (let day = Math.floor((start - 8 * HOUR) / DAY) * DAY; day + 17 * HOUR < end; day += DAY) {
    result += Math.max(0, Math.min(end, day + 29 * HOUR) - Math.max(start, day + 17 * HOUR));
  }
  return result;
}

export function computeFleet({ log, registry, now = Date.now(), since = now - 24 * HOUR, holders = null, probes = null, samples = null, health = null }) {
  if (!Number.isFinite(since) || !Number.isFinite(now) || since >= now) throw Error('report window must start before now');
  const warnings = [], resources = new Map(), active = new Map(), pending = new Map(), queues = new Map(), latestTake = new Map();
  const hostAliases = new Map(), hostPrefixes = new Map();
  const buildDurations = { solo: [], concurrent: [] };
  let dynamicLocal = false;
  const duration = now - since, workDuration = workHoursMs(since, now);
  for (const line of registry.split('\n').filter(l => l.trim() && !l.startsWith('#'))) {
    const [id, kind, policy, , ...description] = line.split('\t');
    if (!id || !kind || !policy || !description.length || resources.has(id)) throw Error('invalid or duplicate resource registry row');
    const details = description.join('\t');
    if (id === 'heavy-build') dynamicLocal = details.split(/\s+/).includes('dynamic-local');
    const host = kind === 'remote' ? remoteHost(details) : null;
    const row = { id, kind, policy, box: kind === 'remote' ? host ?? 'unknown-remote' : 'mini',
      busyMs: 0, workBusyMs: 0, takes: 0, waits: [], currentHolders: [] };
    resources.set(id, row);
    if (host && id.startsWith('devbox-host-')) {
      row.intervals = [];
      row.diskRoot = /(?:^|\s)root=(\S+)/.exec(details)?.[1];
      row.inputsMount = /(?:^|\s)inputs-mount=(\S+)/.exec(details)?.[1];
      hostPrefixes.set('devbox-cn-' + id.slice('devbox-host-'.length), row);
      const aliases = /(?:^|\s)aliases=(\S+)/.exec(details)?.[1];
      for (const alias of aliases?.split(',') ?? []) hostAliases.set(alias, row);
      if (details.split(/\s+/).includes('leases-only')) row.resolverOnly = true;
    }
  }
  if (dynamicLocal) for (const row of resources.values()) {
    if (/^heavy-(?:build(?:-\d+)?|lane-\d+)$/.test(row.id)) row.resolverOnly = true;
  }
  // Match the registry namespace used by res. Explicit numbered rows take precedence.
  const resourceFor = id => {
    if (resources.has(id)) return resources.get(id);
    if (hostAliases.has(id)) return hostAliases.get(id);
    const prefix = /^(.+)-[1-9][0-9]*$/.exec(id)?.[1];
    return hostPrefixes.get(prefix);
  };
  let invalidLines = 0;
  const events = log.split('\n').filter(l => l.trim() && !l.startsWith('#')).flatMap(line => {
    const [time, event, resource, holder, ...detail] = line.split('\t'), t = timestamp(time);
    if (!Number.isFinite(t) || !event || !resource || holder == null) { invalidLines++; return []; }
    return t <= now ? [{ t, event, resource, holder, detail: detail.join('\t') }] : [];
  }).sort((a, b) => a.t - b.t);
  const close = (id, end) => {
    const hold = active.get(id), resource = resourceFor(id);
    if (!hold) return;
    if (resource) {
      const start = Math.max(since, hold.t);
      if (end > start) {
        if (resource.intervals) resource.intervals.push([start, end]);
        else {
          resource.busyMs += end - start;
          resource.workBusyMs += workHoursMs(start, end);
        }
      }
    }
    active.delete(id);
  };
  for (const e of events) {
    // Only take records append (project/task); return records contain the exact
    // holder name, which may itself end with parentheses.
    const by = e.event === 'take' ? identity(e.holder) : e.holder, resource = resourceFor(e.resource);
    if (e.event === 'take') {
      if (active.get(e.resource)?.by !== by) {
        close(e.resource, e.t); active.set(e.resource, { t: e.t, by });
        if (resource && e.t >= since) resource.takes++;
      }
      latestTake.set(e.holder, e);
    } else if (['return', 'reclaim', 'reclaim-stale', 'rollback'].includes(e.event)) {
      if (e.event !== 'return' || active.get(e.resource)?.by === by) close(e.resource, e.t);
    }
    if (e.event === 'return' && /^heavy-build(?:-[23])?$/.test(e.resource)) {
      const mode = /(?:^|\s)build_mode=(solo|concurrent)(?:\s|$)/.exec(e.detail)?.[1];
      const peak = Number(/(?:^|\s)peak_concurrent=(\d+)(?:\s|$)/.exec(e.detail)?.[1]);
      const seconds = Number(/(?:^|\s)duration_seconds=(\d+)(?:\s|$)/.exec(e.detail)?.[1]);
      if (mode && Number.isSafeInteger(peak) && peak > 0 && Number.isSafeInteger(seconds) && seconds >= 0 &&
          (mode === 'solo' ? peak === 1 : peak > 1)) buildDurations[mode].push(seconds / 60);
      else if (/build_mode=|peak_concurrent=|duration_seconds=/.test(e.detail)) warnings.push('Malformed build-duration telemetry skipped.');
    }
    const key = `${e.resource}\t${e.holder}`;
    if (e.event === 'waiter-start') pending.set(key, e.t);
    if (['waiter-acquire', 'waiter-timeout', 'waiter-cancel'].includes(e.event)) {
      const start = pending.get(key); pending.delete(key);
      if (e.event === 'waiter-acquire' && start != null && e.t >= since) {
        const minutes = (e.t - start) / 60000;
        if (!queues.has(e.resource)) queues.set(e.resource, []);
        queues.get(e.resource).push(minutes);
        const selected = /(?:^|\s)(?:slot|lane)=([^\s]+)/.exec(e.detail)?.[1] ??
          (resource ? e.resource : latestTake.get(e.holder)?.resource);
        resourceFor(selected)?.waits.push(minutes);
        // Build waits also belong to the build mutex, but totals use lanes only.
        if (e.resource === 'heavy-build' && selected !== 'heavy-build') resources.get('heavy-build')?.waits.push(minutes);
      }
    }
  }
  const journalHolders = [...active].map(([id, hold]) => ({ id, by: hold.by, since: new Date(hold.t).toISOString() }));
  for (const id of [...active.keys()]) close(id, now);
  for (const hold of holders ?? journalHolders) resourceFor(hold.id)?.currentHolders.push(hold);
  for (const resource of hostPrefixes.values()) {
    // A host is busy whenever at least one of its leases is active.
    let coveredUntil = since;
    for (const [start, end] of resource.intervals.sort((a, b) => a[0] - b[0])) {
      const uncovered = Math.max(start, coveredUntil);
      if (end <= uncovered) continue;
      resource.busyMs += end - uncovered;
      resource.workBusyMs += workHoursMs(uncovered, end);
      coveredUntil = end;
    }
  }
  if (holders == null) warnings.push('Current holders inferred from the journal; lock snapshot unavailable.');
  if (invalidLines) warnings.push(`${invalidLines} malformed journal lines skipped; occupancy may be incomplete.`);
  const summarize = (members, id) => {
    const busyMs = members.reduce((sum, r) => sum + r.busyMs, 0), capacityMs = duration * members.length;
    const workBusyMs = members.reduce((sum, r) => sum + r.workBusyMs, 0);
    return { id, slots: members.length, busyHours: round(busyMs / HOUR), capacityHours: round(capacityMs / HOUR),
      busyPct: capacityMs ? round(100 * busyMs / capacityMs) : null,
      idlePct: capacityMs ? round(100 * (1 - busyMs / capacityMs)) : null,
      workIdlePct: workDuration && members.length ? round(100 * (1 - workBusyMs / (workDuration * members.length))) : null,
      takes: members.reduce((sum, r) => sum + r.takes, 0), waits: waitStats(members.flatMap(r => r.waits)),
      currentHolders: members.flatMap(r => r.currentHolders) };
  };
  const all = [...resources.values()], open = all.filter(r => r.policy === 'open' && !r.resolverOnly);
  // The build mutex overlaps a lane; count compute slot-hours once in mini totals.
  const mini = open.filter(r => /^heavy-lane-\d+$/.test(r.id));
  const devbox = open.filter(r => r.kind === 'remote');
  const weightedHosts = new Set(devbox.filter(r => r.intervals).map(r => r.box));
  const boxes = [...new Set(all.filter(r => r.kind === 'remote').map(r => r.box))].sort().map(host => {
    const box = summarize(devbox.filter(r => r.box === host), host);
    const probe = probes?.hosts?.[host] ?? probes?.[host];
    box.diskFreeGiB = Number.isFinite(probe?.freeGiB) ? probe.freeGiB : null;
    box.diskProbedAt = probe?.probedAt ?? null;
    const probedAt = Date.parse(box.diskProbedAt);
    box.diskProbeStale = !Number.isFinite(probedAt) || now - probedAt > DAY || probedAt > now;
    const layout = all.find(row => row.box === host && row.inputsMount);
    if (layout) {
      const matches = row => row?.diskRoot === layout.diskRoot && row?.inputsMount === layout.inputsMount;
      const sample = samples?.[host];
      const sampleAt = sample?.at * 1000;
      const fromSample = matches(sample) && Number.isFinite(sampleAt) && sampleAt <= now
        && (!matches(probe) || !Number.isFinite(probedAt) || sampleAt >= probedAt);
      const reading = fromSample ? sample : matches(probe) ? probe : null;
      const at = fromSample ? new Date(sampleAt).toISOString() : reading?.probedAt ?? null;
      const stale = fromSample ? now - sampleAt > 300000 : box.diskProbeStale;
      const gib = value => Number.isFinite(value) && value >= 0 ? value : null;
      box.filesystems = [
        { role: 'runner', path: layout.diskRoot, freeGiB: gib(reading?.freeGiB),
          totalGiB: gib(reading?.diskTotalGiB ?? reading?.totalGiB), probedAt: at, stale },
        { role: 'inputs', path: layout.inputsMount, freeGiB: gib(reading?.inputsFreeGiB),
          totalGiB: gib(reading?.inputsTotalGiB), probedAt: at, stale },
      ];
    }
    box.quarantined = !!health?.[host]?.manual || (health?.[host]?.quarantinedUntil ?? 0) * 1000 > now;
    return box;
  });
  const totals = { mini: dynamicLocal ? { ...summarize([], 'mini'), dynamic: true, slots: null, capacityHours: null }
    : summarize(mini, 'mini'), devbox: summarize(devbox, 'devbox') };
  const queueRows = [...queues].map(([id, values]) => ({ id, ...waitStats(values) }));
  const recommendations = [];
  for (const box of boxes) if (box.workIdlePct > 70) {
    const action = weightedHosts.has(box.id) ? 'move more work to this box.' : 'move more work to this box or reduce its slots.';
    recommendations.push(`${box.id}: ${box.workIdlePct}% idle in 09:00–21:00 PST; ${action}`);
  }
  for (const queue of queueRows) if (queue.id !== 'heavy-build' && queue.p90Minutes > 10)
    recommendations.push(`${queue.id}: wait p90 ${queue.p90Minutes} min; ${dynamicLocal && queue.id.startsWith('heavy-lane') ? 'inspect measured headroom or move portable work to another pool.' : 'review capacity or move work to another pool.'}`);
  return { schema: 1, since: new Date(since).toISOString(), until: new Date(now).toISOString(),
    timezone: 'work hours: PST (UTC-08:00); unzoned journal timestamps: local collector time',
    basis: 'Capacity counts currently open rows over the full window. Slot rows count reservation-hours; weighted devbox rows count host-hours with any lease active. Numbered mini totals apply only to legacy registries; weighted local capacity has no fixed denominator.',
    warnings, resources: all.filter(r => !dynamicLocal || !/^heavy-(?:build(?:-\d+)?|lane-\d+)$/.test(r.id)).map(r => ({ ...summarize([r], r.id), kind: r.kind, policy: r.policy, box: r.box })),
    boxes, totals, queues: queueRows, buildDurations: { solo: waitStats(buildDurations.solo), concurrent: waitStats(buildDurations.concurrent) }, recommendations };
}

export function readFleet({ directory = process.env.RES_DIR || process.env.RULES_SHARED || path.join(os.homedir(), '.claude/orchestrator/_shared'), ...options } = {}) {
  const warnings = [];
  const readOptional = name => {
    try { return JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') warnings.push(`${name} unavailable or invalid.`); return null; }
  };
  let holders = null;
  try {
    holders = [];
    for (const name of fs.readdirSync(path.join(directory, 'locks')).filter(n => n.endsWith('.d'))) {
      try {
        const info = Object.fromEntries(fs.readFileSync(path.join(directory, 'locks', name, 'info'), 'utf8').trim().split('\n').map(line => line.split('\t')));
        holders.push({ id: name.slice(0, -2), by: info.by ?? '?', project: info.project, task: info.task, pid: info.pid, since: info.since });
      } catch (error) { if (error.code !== 'ENOENT') warnings.push(`Holder snapshot unavailable for ${name}.`); }
    }
  } catch (error) { holders = null; if (error.code !== 'ENOENT') warnings.push('Lock snapshot unavailable.'); }
  const registry = fs.readFileSync(path.join(directory, 'resources.tsv'), 'utf8');
  const splitHosts = registry.split('\n').filter(line => line.startsWith('devbox-host-') && /\sinputs-mount=/.test(line))
    .map(remoteHost).filter(host => host && /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host));
  const samples = splitHosts.length ? sharedHostSamples(directory, 'linux', splitHosts) : {};
  for (const host of splitHosts) {
    const sample = readOptional(`devbox-metrics/${host}.json`);
    if (Number.isFinite(sample?.at) && sample.at > (samples[host]?.at ?? 0)) samples[host] = sample;
  }
  const report = computeFleet({ ...options, log: fs.readFileSync(path.join(directory, 'log.tsv'), 'utf8'),
    registry, holders, probes: readOptional('devbox-hosts.json'), samples, health: readOptional('box-health.json') });
  const archiveSamples = [];
  try {
    for (const file of fs.readdirSync(path.join(directory, 'archive/metrics')).sort()) {
      if (!/^(?:mini|\d+(?:\.\d+){3}(?:-retired)?)\.json$/.test(file)) continue;
      const sample = readOptional(`archive/metrics/${file}`);
      if (sample && /^(?:mini|\d+(?:\.\d+){3})$/.test(sample.host) && typeof sample.root === 'string' && /^\/[a-zA-Z0-9._/-]+$/.test(sample.root)
          && [sample.coldBytes, sample.freeBytes].every(v => Number.isSafeInteger(v) && v >= 0) && Number.isFinite(Date.parse(sample.sampledAt))) {
        const { host, root, coldBytes, freeBytes, sampledAt } = sample;
        archiveSamples.push({ host, root, coldBytes, freeBytes, sampledAt, stale: (options.now ?? Date.now()) - Date.parse(sampledAt) > 3 * HOUR });
      }
    }
  } catch (error) { if (error.code !== 'ENOENT') warnings.push('Cold archive metrics unavailable.'); }
  if (archiveSamples.length) report.coldArchives = archiveSamples;
  const archiveAlerts = new Map();
  for (const sample of archiveSamples) {
    const alert = archiveAlerts.get(sample.host) ?? { host: sample.host, coldBytes: 0, consecutiveFailures: 0 };
    alert.coldBytes += sample.coldBytes;
    archiveAlerts.set(sample.host, alert);
  }
  for (const host of ['10.37.251.219', '10.199.23.51', '10.37.121.175']) {
    const pass = readOptional(`archive/sweep-status/${host}.json`);
    if (pass?.host !== host || !Number.isSafeInteger(pass.consecutiveFailures) || pass.consecutiveFailures < 2
        || !Number.isFinite(Date.parse(pass.checkedAt))) continue;
    const alert = archiveAlerts.get(host) ?? { host, coldBytes: 0 };
    archiveAlerts.set(host, { ...alert, consecutiveFailures: pass.consecutiveFailures });
  }
  const actionable = [...archiveAlerts.values()].filter(a => a.coldBytes > 20 * 2 ** 30 || a.consecutiveFailures >= 2);
  if (actionable.length) report.coldArchiveAlerts = actionable;
  report.warnings.push(...warnings); return report;
}

const number = value => value == null ? '?' : String(value);
const disks = box => box.filesystems?.map(disk => `${disk.role} ${disk.path}: ${number(disk.freeGiB)}/${number(disk.totalGiB)} GiB free` +
  (disk.probedAt ? ` (${disk.probedAt}${disk.stale ? ', STALE' : ''})` : ' (probe unavailable)')).join('; ');
const coldArchiveLines = report => [
  ...(report.coldArchiveAlerts || []).map(a => {
    const reasons = [];
    if (a.coldBytes > 20 * 2 ** 30) reasons.push(`${round(a.coldBytes / 2 ** 30)} GiB cold (limit 20 GiB)`);
    if (a.consecutiveFailures >= 2) reasons.push(`${a.consecutiveFailures} consecutive failed passes`);
    return `COLD ARCHIVE ALERT ${a.host}: ${reasons.join('; ')}`;
  }),
  ...(report.coldArchives || []).map(a =>
    `Cold archive ${a.host} ${a.root}: ${round(a.coldBytes / 2 ** 30)} GiB awaiting archive; ${round(a.freeBytes / 2 ** 30)} GiB free (${a.sampledAt}${a.stale ? ', STALE' : ''})`),
];
export function fleetBoxLines(report) {
  const boxes = [report.totals.mini, ...report.boxes].map(box => box.dynamic ? 'mini: weighted local compute; see res status local for claims and headroom' : `${box.id}: ${box.slots} slots, busy ${number(box.busyPct)}%, idle ${number(box.idlePct)}%, wait p90 ${number(box.waits.p90Minutes)} min, ${box.currentHolders.length} held` +
    (box.id === 'mini' ? '' : disks(box) ? `, ${disks(box)}` : `, disk free ${number(box.diskFreeGiB)} GiB${box.diskProbedAt ? ` (probe ${box.diskProbedAt}${box.diskProbeStale ? ', STALE' : ''})` : ' (probe unavailable)'}${box.quarantined ? ', QUARANTINED' : ''}`));
  return [...boxes, ...coldArchiveLines(report)];
}

export function formatFleet(report) {
  const lines = [`Fleet ${report.since} → ${report.until}`, report.basis, ...report.warnings.map(w => `NOTE: ${w}`),
    'Resource | box | busy h | busy % | idle % | takes | waits p50/p90/max min | current holders'];
  for (const r of report.resources) lines.push(`${r.id} | ${r.box} | ${r.busyHours} | ${number(r.busyPct)} | ${number(r.idlePct)} | ${r.takes} | ${[r.waits.p50Minutes, r.waits.p90Minutes, r.waits.maxMinutes].map(number).join('/')} | ${r.currentHolders.map(h => h.by).join(', ') || '-'}`);
  lines.push('', 'Box | slots | busy h | busy % | idle % | takes | waits p50/p90/max min | current holders | disk free GiB / probe');
  for (const box of [report.totals.mini, ...report.boxes]) {
    const disk = box.id === 'mini' ? '-' : disks(box) ?? `${number(box.diskFreeGiB)} / ${box.diskProbedAt ?? 'unavailable'}${box.diskProbedAt && box.diskProbeStale ? ' STALE' : ''}`;
    lines.push(`${box.id}${box.quarantined ? ' QUARANTINED' : ''} | ${box.slots ?? 'weighted'} | ${box.dynamic ? '-' : box.busyHours} | ${number(box.busyPct)} | ${number(box.idlePct)} | ${box.takes} | ${[box.waits.p50Minutes, box.waits.p90Minutes, box.waits.maxMinutes].map(number).join('/')} | ${box.currentHolders.map(h => `${h.id}: ${h.by}`).join(', ') || '-'} | ${disk}`);
  }
  for (const group of Object.values(report.totals).filter(group => !group.dynamic)) lines.push(`${group.id} total: ${group.busyHours}/${group.capacityHours} resource-hours busy (${number(group.busyPct)}%), ${group.takes} takes`);
  for (const queue of report.queues) lines.push(`${queue.id} queue: ${queue.count} acquisitions, wait p50/p90/max ${[queue.p50Minutes, queue.p90Minutes, queue.maxMinutes].map(number).join('/')} min`);
  const duration = mode => `${mode} n=${report.buildDurations?.[mode]?.count ?? 0} p50/p90/max ${['p50Minutes', 'p90Minutes', 'maxMinutes'].map(key => number(report.buildDurations?.[mode]?.[key])).join('/')} min`;
  lines.push(`Build durations: ${duration('solo')}; ${duration('concurrent')}`);
  lines.push(...coldArchiveLines(report));
  lines.push(...report.recommendations.map(r => `Recommendation: ${r}`));
  return lines.join('\n');
}
