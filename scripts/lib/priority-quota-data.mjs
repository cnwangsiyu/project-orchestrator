// Read only public numeric quota history and worker lifecycle metadata.
import { normalizeTraeDaily } from './trae-quota-aliases.mjs';
import { readEvents, quotaRunningWorkers } from './worker-events.mjs';
import { readQuotaWarnings } from './worker-quota-warnings.mjs';

const MINUTE = 60000, WINDOW = 120 * MINUTE;
const canonical = model => Object.keys(normalizeTraeDaily({ [String(model ?? '').toLowerCase()]: {} }))[0];
const matching = (rows, account, model) => [...new Map(rows.filter(r => r.account === account
  && canonical(r.actualModel ?? r.model) === model && !['queued', 'waiting'].includes(r.status))
  .map(r => [JSON.stringify([r.thread ?? r.runId, r.turn]), r])).values()];

// Never divide an old aggregate by today's concurrency. Only samples recording
// the same positive turn count establish a per-turn rate; older samples are a
// conservative aggregate upper bound for one turn.
export function priorityBurn(samples, { now, resetsAt, used, limit }) {
  const byTime = new Map();
  for (const s of samples) if (Number.isFinite(s.t) && s.t <= now && now - s.t <= WINDOW
    && s.resetsAt === resetsAt && s.limit === limit && Number.isFinite(s.used) && s.used >= 0)
    if (!byTime.has(s.t) || byTime.get(s.t).used !== s.used || s.runningTurns != null
      || byTime.get(s.t).runningTurns == null) byTime.set(s.t, s);
  const ordered = [...byTime.values()].sort((a, b) => a.t - b.t);
  const rates = [];
  let segmentStart = 0;
  for (let i = 1; i < ordered.length; i++) {
    const b = ordered[i];
    if (b.used < ordered[i - 1].used) { rates.length = 0; segmentStart = i; continue; }
    if (b.used > used) continue;
    // Frequent samples still establish a five-minute window. Checking only
    // adjacent samples would discard a minute-by-minute sampler's whole history.
    for (let j = segmentStart; j < i; j++) {
      const a = ordered[j], minutes = (b.t - a.t) / MINUTE;
      if (minutes < 5 || minutes > 60) continue;
      const measuredCount = a.runningTurns > 0 && ordered.slice(j, i + 1).every(s => s.runningTurns === a.runningTurns);
      const count = measuredCount ? a.runningTurns : 1;
      const rate = (b.used - a.used) / minutes / count;
      if (rate > 0) rates.push({ rate, basis: measuredCount ? 'recent per-turn bucket history' : 'recent bucket history (aggregate upper bound)' });
    }
  }
  if (!rates.length) return null;
  const peak = rates.reduce((a, b) => a.rate >= b.rate ? a : b);
  return { perTurnPerMin: peak.rate, basis: peak.basis, samples: rates.length };
}

export function readPriorityQuotaData(shared, quotaHistory, now, { rows, warnings, alive } = {}) {
  try { rows ??= readEvents(`${shared}/worker-events.jsonl`); } catch { rows = []; }
  try { warnings ??= readQuotaWarnings(`${shared}/worker-quota-warnings.json`); } catch { warnings = { buckets: {} }; }
  const running = quotaRunningWorkers(rows.filter(r => r.t == null || r.t <= now), alive);
  return (account, model, usage, sampledAt) => {
    const runningTurns = matching(running, account, model).length;
    const saved = Object.values(warnings.buckets ?? {}).filter(b => b.account === account
      && canonical(b.model) === model && b.resetsAt === usage?.resetsAt);
    const samples = saved.flatMap(b => (b.samples ?? []).map(s => ({ ...s, resetsAt: b.resetsAt })));
    for (const row of quotaHistory) if (row.trae?.name === account) {
      const q = normalizeTraeDaily(row.trae.daily)?.[model];
      if (q) samples.push({ t: row.t, ...q });
    }
    if (usage) samples.push({ ...usage, t: sampledAt, runningTurns });
    return { runningTurns, priorityBurn: usage ? priorityBurn(samples, { ...usage, now }) : null };
  };
}
