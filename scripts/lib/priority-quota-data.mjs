// Read only public numeric quota history and worker lifecycle metadata.
import { readProjectAliases } from './project-aliases.mjs';
import { normalizeTraeDaily } from './trae-quota-aliases.mjs';
import { readEvents, quotaRunningWorkers } from './worker-events.mjs';
import { readQuotaWarnings } from './worker-quota-warnings.mjs';
import { median, workMinutes, ETA, RUNNING_QUOTA_RESERVE_MIN } from './eta.mjs';

const MINUTE = 60000, WINDOW = 120 * MINUTE;
const canonical = model => Object.keys(normalizeTraeDaily({ [String(model ?? '').toLowerCase()]: {} }))[0];

const matching = (rows, account, model) => [...new Map(rows.filter(r => r.account === account
  && canonical(r.actualModel ?? r.model) === model && !['queued', 'waiting'].includes(r.status))
  .map(r => [JSON.stringify([r.thread ?? r.runId, r.turn]), r])).values()];

// Keep aggregate and per-turn rates distinct. Prefer longer windows and their
// median so a short burst cannot become every worker's projected burn rate.
export function priorityBurn(samples, { now, resetsAt, used, limit }) {
  const byTime = new Map();
  for (const s of samples) if (Number.isFinite(s.t) && s.t <= now && now - s.t <= WINDOW
    && s.resetsAt === resetsAt && s.limit === limit && Number.isFinite(s.used) && s.used >= 0)
    if (!byTime.has(s.t) || byTime.get(s.t).used !== s.used || s.runningTurns != null
      || byTime.get(s.t).runningTurns == null) byTime.set(s.t, s);
  const ordered = [...byTime.values()].sort((a, b) => a.t - b.t);
  const windows = [];
  let segmentStart = 0;
  for (let i = 1; i < ordered.length; i++) {
    const b = ordered[i];
    if (b.used < ordered[i - 1].used) { windows.length = 0; segmentStart = i; continue; }
    if (b.used > used) continue;
    const j = ordered.findIndex((a, index) => index >= segmentStart && index < i
      && b.t - a.t >= 5 * MINUTE && b.t - a.t <= 60 * MINUTE);
    if (j < 0 || b.used <= ordered[j].used) continue;
    const a = ordered[j], minutes = (b.t - a.t) / MINUTE, span = ordered.slice(j, i + 1);
    const countsKnown = span.every(s => Number.isInteger(s.runningTurns) && s.runningTurns > 0);
    const workerMinutes = countsKnown ? span.slice(1).reduce((sum, s, k) =>
      sum + (s.t - span[k].t) / MINUTE * (s.runningTurns + span[k].runningTurns) / 2, 0) : null;
    windows.push({ minutes, aggregate: (b.used - a.used) / minutes,
      perTurn: workerMinutes > 0 ? (b.used - a.used) / workerMinutes : null });
  }
  if (!windows.length) return null;
  const longer = windows.filter(w => w.minutes >= 30), selected = longer.length ? longer : windows;
  const perTurnPerMin = median(selected.map(w => w.perTurn)), aggregatePerMin = median(selected.map(w => w.aggregate));
  return { perTurnPerMin, aggregatePerMin,
    basis: perTurnPerMin === null ? 'recent aggregate bucket history' : 'recent per-turn bucket history', samples: selected.length };
}

export function readPriorityQuotaData(shared, quotaHistory, now, { rows, warnings, alive, routeRows = [] } = {}) {
  const aliases = readProjectAliases(shared);
  try { rows ??= readEvents(`${shared}/worker-events.jsonl`); } catch { rows = []; }
  try { warnings ??= readQuotaWarnings(`${shared}/worker-quota-warnings.json`); } catch { warnings = { buckets: {} }; }
  const running = quotaRunningWorkers(rows.filter(r => r.t == null || r.t <= now), alive);
  const timed = routeRows.filter(r => r.kind === 'outcome' && r.result === 'pass' && r.minutes > 0
    && !['infra', 'transport', 'transport-failed', 'policy-block', 'queue-too-slow', 'cancelled-no-work'].includes(r.cause));
  const counts = new Map();
  const historical = t => {
    if (!counts.has(t)) counts.set(t, quotaRunningWorkers(rows.filter(r => r.t <= t), () => true));
    return counts.get(t);
  };
  const remainingWork = row => {
    const rawStart = row.firstWorkAt ?? row.startedAt ?? row.t;
    const start = Number.isFinite(rawStart) && rawStart <= now ? rawStart : now;
    const route = routeRows.findLast(r => r.kind === 'route' && r.t <= start && r.pick?.account === row.account
      && canonical(r.pick.model) === canonical(row.actualModel ?? row.model)
      && (row.routeId ? r.routeId === row.routeId : aliases.same(r.project, row.project)
        && aliases.bareTask(r.project, r.name) === aliases.bareTask(row.project, row.name ?? row.task)));
    const category = row.category ?? route?.category ?? 'implement';
    const tier = row.tier ?? route?.tier ?? (category === 'implement-hard' ? 'hard' : 'normal');
    const effort = row.effort ?? route?.pick?.effort;
    const pooled = timed.filter(r => r.category === category && (!effort || (r.actual?.[0] ?? r.first)?.effort === effort));
    const exact = pooled.filter(r => r.actualStatus === 'KNOWN' && r.actual?.length === 1
      && r.actual[0].account === row.account && canonical(r.actual[0].model) === canonical(row.actualModel ?? row.model));
    const recordedEstimate = row.workMin ?? row.estimate?.workMin ?? route?.workEstimateMin ?? route?.balance?.headroom?.workMin;
    const estimateMin = Number.isFinite(recordedEstimate) && recordedEstimate > 0 ? recordedEstimate
      : workMinutes(category, tier, exact.length >= ETA.historyMin ? exact : pooled, effort);
    const elapsedMin = Math.max(0, (now - start) / MINUTE);
    return { id: `${row.thread ?? row.runId}:${row.turn ?? ''}`, estimateMin, elapsedMin,
      remainingMin: Math.min(ETA.workMin.hard, Math.max(RUNNING_QUOTA_RESERVE_MIN, estimateMin - elapsedMin)) };
  };
  return (account, model, usage, sampledAt) => {
    const live = matching(running, account, model), runningTurns = live.length;
    const saved = Object.values(warnings.buckets ?? {}).filter(b => b.account === account
      && canonical(b.model) === model && b.resetsAt === usage?.resetsAt);
    const samples = saved.flatMap(b => (b.samples ?? []).map(s => ({ ...s, resetsAt: b.resetsAt })));
    for (const row of quotaHistory) if (row.trae?.name === account) {
      const q = normalizeTraeDaily(row.trae.daily)?.[model];
      // The log write follows the quota read. Align with warning timestamps.
      if (q) samples.push({ ...q, t: row.trae.sampledAt ?? row.t });
    }
    if (usage) samples.push({ ...usage, t: sampledAt, runningTurns });
    for (const s of samples) if (s.runningTurns == null && s.t <= now && now - s.t <= WINDOW)
      s.runningTurns = matching(historical(s.t), account, model).length || null;
    return { runningTurns, runningWork: live.map(remainingWork),
      priorityBurn: usage ? priorityBurn(samples, { ...usage, now }) : null };
  };
}
