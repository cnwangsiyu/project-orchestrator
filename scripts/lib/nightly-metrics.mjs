import { readProjectAliases } from './project-aliases.mjs';
import { nightlyRecipients, weeklyReviewFindings } from './nightly-delivery.mjs';
import { retiredOrchestratorTitle } from './hook-context.mjs';
import { normalizeOwners } from './worker-events.mjs';
// Pure calculations over frozen collector output. No CLI, shared writes or model calls.
import fs from 'node:fs';

export const thresholds = JSON.parse(fs.readFileSync(new URL('./nightly-thresholds.json', import.meta.url), 'utf8'));
const fullSessionId = id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const finite = v => typeof v === 'number' && Number.isFinite(v);
const round = v => finite(v) ? +v.toFixed(2) : null;
const entries = v => Object.entries(v ?? {});
const esc = v => String(v ?? 'UNKNOWN').replace(/[|\r\n]/g, ' ');

// Replay the full frozen history to recover holds/waits crossing the 24h boundary.
export function resourceLogMetrics(logText, registryText, now = Date.now()) {
  if (typeof logText !== 'string' || typeof registryText !== 'string') return null;
  const span = 24 * 3600000, since = now - span;
  const registryRows = registryText.split('\n').filter(l => l.trim() && !l.startsWith('#')).map(l => l.split('\t'));
  if (registryRows.some(r => r.length < 4 || !r[0] || !r[1]) || new Set(registryRows.map(r => r[0])).size !== registryRows.length) return null;
  const registry = new Map(registryRows.map(r => [r[0], r[1]]));
  const hosts = registryRows.filter(r => r[1] === 'remote' && /^devbox-host-/.test(r[0]));
  const historicalAliases = hosts.flatMap(r => (r[4]?.match(/(?:^|\s)aliases=([^\s]+)/)?.[1] ?? '').split(',')).filter(id => /^devbox-cn-\d+$/.test(id));
  for (const id of historicalAliases) registry.set(id, 'remote');
  const dynamicLocal = registryRows.some(row => row[0] === 'heavy-build' && row[4]?.split(/\s+/).includes('dynamic-local'));
  const localId = (id) => /^heavy-(?:build(?:-[1-9][0-9]*)?|lane-[1-9][0-9]*)$/.test(id);
  const active = new Map(), occupied = new Map([...registry.keys()].filter(id => !dynamicLocal || !localId(id)).map(id => [id, 0])), projects = new Map(), pending = new Map(), waits = new Map();
  let invalidLines = 0, ignoredDetailLines = 0, localClaimMinutes = 0, previousRecord = false;
  const rows = logText.split('\n').filter(l => l.trim() && !l.startsWith('#')).flatMap(line => {
    const [time, event, resource, holder, detail] = line.split('\t');
    // res timestamps without an offset are in the collector machine's local timezone.
    const t = Date.parse(time?.replace(' ', 'T'));
    if (!finite(t) || !event || !resource || holder == null) {
      // Multiline detail output has no TSV event fields and cannot alter pairing.
      if (event == null && previousRecord) ignoredDetailLines++; else invalidLines++;
      return [];
    }
    previousRecord = true;
    return t <= now ? [{ t, event, resource, holder, weighted: /^profile=(?:heavy|medium|light)$/.test(detail ?? '') }] : [];
  }).sort((a, b) => a.t - b.t);
  const close = (id, end) => {
    const hold = active.get(id); if (!hold) return;
    const ms = Math.max(0, end - Math.max(hold.t, since));
    if (!dynamicLocal || !localId(id)) occupied.set(id, (occupied.get(id) ?? 0) + ms);
    if (hold.weighted) localClaimMinutes += ms / 60000;
    if (hold.weighted || /^heavy-lane-[0-9]+$/.test(id)) projects.set(hold.project, (projects.get(hold.project) ?? 0) + ms);
    active.delete(id);
  };
  for (const r of rows) {
    const identity = /^(.*?) \(([^/()]+)(?:\/[^()]*)?\)$/.exec(r.holder);
    const by = identity?.[1] ?? r.holder, project = identity?.[2] ?? 'UNKNOWN';
    if (r.event === 'take') {
      if (active.get(r.resource)?.by === by) continue;
      close(r.resource, r.t); active.set(r.resource, { t: r.t, by, project, weighted: r.weighted && localId(r.resource) });
      if ((!dynamicLocal || !localId(r.resource)) && !occupied.has(r.resource)) occupied.set(r.resource, 0);
    } else if (r.event === 'return' || r.event === 'reclaim' || r.event === 'rollback') {
      if (r.event !== 'return' || active.get(r.resource)?.by === by) close(r.resource, r.t);
    }
    if (r.resource !== 'heavy-lane-any' && r.resource !== 'devbox-cn-any') continue;
    const key = `${r.resource}\t${r.holder}`;
    // A new start supersedes an abandoned/signal-cancelled wait by this holder.
    // Rejoin records leave that original start intact.
    if (r.event === 'waiter-start') pending.set(key, r.t);
    if (r.event === 'waiter-acquire' || r.event === 'waiter-timeout') {
      const start = pending.get(key); pending.delete(key);
      if (r.event === 'waiter-acquire' && start != null && r.t >= since) {
        const list = waits.get(r.resource) ?? []; list.push((r.t - start) / 60000); waits.set(r.resource, list);
      }
    }
  }
  for (const id of active.keys()) close(id, now);
  const queue = Object.fromEntries(['heavy-lane-any', 'devbox-cn-any'].map(id => {
    const minutes = (waits.get(id) ?? []).sort((a, b) => a - b);
    return [id, { count: minutes.length, p90Minutes: minutes.length ? minutes[Math.ceil(minutes.length * .9) - 1] : null }];
  }));
  const legacyPool = [...registry].filter(([id, kind]) => kind === 'remote' && /^devbox-cn-[0-9]+$/.test(id)).map(([id]) => id);
  const observedPool = [...occupied.keys()].filter(id => /^devbox-cn-(?:[0-9]+|(?:\d+\.){3}\d+-\d+)$/.test(id));
  const heavyPool = [...new Set([...legacyPool, ...(hosts.length ? observedPool : [])])];
  const hostCores = hosts.map(r => Number(r[4]?.match(/(?:^|\s)cores=(\d+)/)?.[1]));
  const capacityCores = hosts.length && hostCores.every(n => n > 0) ? hostCores.reduce((a, b) => a + b, 0) : null;
  const occupiedMinutes = heavyPool.reduce((n, id) => n + (occupied.get(id) ?? 0), 0) / 60000;
  return { since, until: now, invalidLines, ignoredDetailLines, localClaimMinutes,
    occupancy: Object.fromEntries([...occupied].map(([id, ms]) => [id, { occupiedMinutes: ms / 60000, occupancyPct: ms / span * 100 }])),
    queues: queue, devboxHeavyPool: { ids: heavyPool, hosts: hosts.map(r => r[0]), capacityCores, occupiedMinutes,
      capacityBasis: hosts.length ? 'migrated host cores from frozen registry; historical aliases are not slot capacity' : 'fixed registered heavy slots',
      coverageBasis: hosts.length ? 'hold minutes only; per-claim reserved cores and fresh host capacity absent from TSV' : 'full frozen take/return history over registered slots',
      occupancyPct: !hosts.length && heavyPool.length ? occupiedMinutes / (1440 * heavyPool.length) * 100 : null },
    topMiniProjects: [...projects].filter(([, ms]) => ms > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([project, ms]) => ({ project, occupiedMinutes: ms / 60000 })) };
}

export function computeNightly({ day, review, resources, usage, agents, roster, resourceLog, resourceRegistry, previousUnknownClasses = [], evidence = {}, config = thresholds, now = Date.now() }) {
  const metrics = [], findings = [], unknown = new Map();
  const pointer = (source, field) => `${evidence[source] ?? source}#${field}`;
  // Each missing-evidence class keeps its own pointers, so a new class is reported with its evidence only.
  const markUnknown = (name, source, field) => unknown.set(name, (unknown.get(name) ?? new Set()).add(pointer(source, field)));
  const historyPointer = field => pointer('metrics', `resourceHistory.${field}`);
  const add = (id, value, limit, source, field, { project = null, owner = null, ownerResolution, comparison = 'observe',
    unknownClass = id, sampleCount, triggered = comparison === 'above' ? value > limit : comparison === 'below' ? value < limit
      : comparison === 'at-or-below' ? value <= limit : false } = {}) => {
    const missing = value == null;
    if (missing && unknownClass) markUnknown(unknownClass, source, field);
    const row = { id, project, owner, value, threshold: limit, comparison, status: missing ? 'UNKNOWN' : triggered ? 'FINDING' : 'OK', evidence: [pointer(source, field)] };
    if (sampleCount !== undefined) row.sampleCount = sampleCount;
    if (ownerResolution) row.ownerResolution = ownerResolution;
    metrics.push(row);
    if (!missing && triggered) findings.push({ ...row, class: id.split('/')[0] });
  };
  const rules = review?.globalRules;
  const aliases = readProjectAliases();
  const ownerFor = project => rules?.acknowledgements?.find(a => aliases.same(a.project, project))?.session ?? null;
  const projects = review?.reviews?.window?.byProject;
  if (!projects) add('review-share', null, null, 'review', 'reviews.window.byProject');
  for (const [project, p] of entries(projects)) {
    add(`review-share/${project}`, p.dispatches > 0 ? p.reviews / p.dispatches * 100 : null, null, 'review', `reviews.window.byProject.${project}`,
      { project, owner: ownerFor(project), comparison: 'observe', unknownClass: 'review-share' });
    add(`review-yield/${project}`, p.reviews > 0 ? `${p.yield?.blocking ?? 'UNKNOWN'}/${p.yield?.known ?? 'UNKNOWN'} known; ${p.yield?.unknown ?? 'UNKNOWN'} unknown; mandatory ${p.requiredReviews}; second ${p.secondReviewers}; re-review ${p.reReviews}` : 'no reviews', null, 'review', `reviews.window.byProject.${project}.yield`, { project });
    if (p.reviews > 0 && (!p.yield || p.yield.unknown > 0)) markUnknown('review-yield', 'review', `reviews.window.byProject.${project}.yield`);
  }
  for (const [id, key, limit] of [['unrouted', 'unrouted', config.unroutedMax], ['mismatches', 'launchMismatches', config.mismatchesMax], ['personal-approval', 'personalQuotaWithoutOK', config.missingPersonalApprovalMax]]) {
    const rows = rules?.[key];
    add(id, Array.isArray(rows) ? rows.length : null, limit, 'review', `globalRules.${key}`, { comparison: 'above' });
    if (findings.at(-1)?.id === id) {
      // Retain attribution without treating attribution as a route or removing historical launches.
      findings.at(-1).items = rows.map(r => ({ name: r.name, project: r.project ?? null,
        owner: r.attributedOwner ?? r.orchestrator ?? ownerFor(r.project), evidence: pointer('review', `globalRules.${key}`) }));
    }
  }
  add('launch-evidence-gaps', rules?.coverage?.decisionsWithoutLaunchEvidence ?? null, null, 'review', 'globalRules.coverage');
  if (rules?.coverage?.decisionsWithoutLaunchEvidence > 0) markUnknown('launch-evidence', 'review', 'globalRules.coverage');
  const acks = rules?.acknowledgements;
  add('rules-acks', Array.isArray(acks) ? `${acks.filter(a => a.current).length}/${acks.length} current` : null, null, 'review', 'globalRules.acknowledgements');
  const liveSessions = new Map((Array.isArray(agents) ? agents : []).filter(a =>
    fullSessionId(a?.sessionId) && /主对话$/.test(a.name ?? '') && !retiredOrchestratorTitle(a.name)).map(a => [a.sessionId, a]));
  const changedAt = review?.digestChangedAt;
  add('rules-version-age-hours', finite(changedAt) ? Math.max(0, now - changedAt) / 3600000 : null, null,
    'review', 'digestChangedAt', { unknownClass: null });
  let skippedStaleAcks = 0;
  for (const a of acks ?? []) {
    if (a.current === true) continue;
    const session = liveSessions.get(a.session);
    if (!session) {
      if (a.current === false) skippedStaleAcks++;
      continue;
    }
    const sessionSince = finite(session.startedAt) ? session.startedAt : a.staleSince;
    const dueSince = finite(changedAt) && finite(sessionSince) ? Math.max(changedAt, sessionSince, a.staleSince ?? changedAt) : null;
    add(`stale-rules/${a.session}`, a.current === false && finite(dueSince) ? Math.max(0, now - dueSince) / 3600000 : null,
      config.staleRulesHoursMax, 'review', 'globalRules.acknowledgements', { owner: a.session, project: a.project, comparison: 'above', unknownClass: 'rules-acks' });
    if (finite(dueSince)) metrics.at(-1).evidence.push(pointer('review', 'digestChangedAt'), pointer('agents', 'startedAt'));
  }
  add('rules-acks-skipped', Array.isArray(acks) ? skippedStaleAcks : null, null, 'review', 'globalRules.acknowledgements', { unknownClass: null });
  if (!Array.isArray(review?.workerInbox)) add('inbox-p90', null, config.inboxP90MinutesMax, 'review', 'workerInbox');
  for (const i of review?.workerInbox ?? []) {
    const sampleCount = i.finishToAckMs?.sampleCount ?? null;
    const enough = sampleCount >= config.inboxP90SamplesMin;
    const p90 = finite(i.finishToAckMs?.p90) ? i.finishToAckMs.p90 / 60000 : null;
    const empty = sampleCount === 0 && !i.latencyUnknown;
    add(`inbox-p90/${i.owner}`, empty ? '—' : p90, config.inboxP90MinutesMax, 'review', 'workerInbox',
      { owner: i.owner, comparison: enough ? 'above' : 'observe', sampleCount, unknownClass: 'inbox-latency' });
    add(`inbox-pending/${i.owner}`, `${i.unacknowledged}/${i.totalUnacknowledged} pending; ${i.launchesWithoutIdentity} identity gaps; ${i.latencyUnknown} latency gaps`, null, 'review', 'workerInbox', { owner: i.owner });
    if (i.latencyUnknown > 0 || i.launchesWithoutIdentity > 0 || i.ownerStatus === 'UNKNOWN') markUnknown('inbox-identity', 'review', 'workerInbox');
  }
  const coverage = review?.outcomes?.autoCoverage ?? review?.outcomes?.coverage;
  add('auto-outcomes', coverage?.unknownTerminalIdentity > 0 ? null : coverage?.completed > 0 && finite(coverage.autoCompleted) ? coverage.autoCompleted / coverage.completed * 100 : coverage?.completed === 0 ? 100 : null,
    config.autoOutcomeCoveragePctMin, 'review', 'outcomes.autoCoverage', { comparison: 'below' });
  if (coverage?.unknownTerminalIdentity > 0) markUnknown('outcome-identity', 'review', 'outcomes.autoCoverage');
  for (const [vendor, o] of entries(review?.outcomes?.byVendor))
    add(`outcomes/${vendor}`, `${o.firstPass} first pass; ${o.rework} code rework; ${o.nonCodeRework} other rework; ${o.fail} fail; ${o.meanRounds ?? 'UNKNOWN'} mean rounds`, null, 'review', `outcomes.byVendor.${vendor}`);
  const u = resources?.utilisation ?? review?.utilisation;
  for (const [id, value, field] of [
    ['resource-cpu-idle-pct', u?.cpu?.meanIdlePct, 'cpu.meanIdlePct'],
    ['resource-idle-ready-hours', u?.cpu?.hoursIdleAbove50WithReadyTasks, 'cpu.hoursIdleAbove50WithReadyTasks'],
    ['resource-memory-mean-gib', u?.memory?.meanAvailableGiB, 'memory.meanAvailableGiB'],
    ['resource-memory-min-gib', u?.memory?.minAvailableGiB, 'memory.minAvailableGiB'],
    ['resource-pressure-hours', u?.memory?.pressureHours, 'memory.pressureHours'],
    ['resource-local-claim-hours', u?.localClaims?.claimHours, 'localClaims.claimHours'],
    ['resource-queue-hours', u?.queue?.hours, 'queue.hours'],
    ['ttadk-unused-reset-tokens', u?.quota?.ttadk?.tokensUnusedAtReset, 'quota.ttadk.tokensUnusedAtReset']])
    add(id, value ?? null, null, 'resources', `utilisation.${field}`);
  for (const [model, value] of entries(u?.quota?.trae?.highPriorityUnitsUnusedAtResetByModel))
    add(`trae-unused-reset-units/${model}`, value, null, 'resources', `utilisation.quota.trae.highPriorityUnitsUnusedAtResetByModel.${model}`, { unknownClass: 'trae-unused-reset-units' });
  const overGate = u?.cpu?.hoursOverGate ?? null;
  const totalOverGateHours = finite(u?.cpu?.totalOverGateMs) ? u.cpu.totalOverGateMs / 3600000 : overGate;
  const longestOverGate = u?.cpu?.longestOverGateMinutes ?? null;
  add('resource-over-gate-hours', overGate, `> ${config.overGateHoursMax} h total or ≥ ${config.overGateSpanMinutesMin} min continuous`,
    'resources', 'utilisation.cpu.hoursOverGate', { comparison: 'combined',
      triggered: totalOverGateHours > config.overGateHoursMax || longestOverGate >= config.overGateSpanMinutesMin });
  if (longestOverGate !== null) metrics.at(-1).evidence.push(pointer('resources', 'utilisation.cpu.longestOverGateMinutes'));
  add('resource-longest-over-gate-minutes', longestOverGate, null, 'resources', 'utilisation.cpu.longestOverGateMinutes', { unknownClass: null });
  add('resource-coverage-pct', resources?.coverage?.coveragePct ?? null, config.resourceCoveragePctMin, 'resources', 'coverage', { comparison: 'below' });
  for (const [field, value] of entries(resources?.coverage).filter(([k]) => /Minutes$/.test(k))) add(`coverage/${field}`, value, null, 'resources', `coverage.${field}`);
  const resourceHistory = resourceLogMetrics(resourceLog, resourceRegistry, now);
  const historyKnown = resourceHistory && resourceHistory.invalidLines === 0;
  for (const [id, r] of entries(resourceHistory?.occupancy))
    add(`resource-log-occupancy-pct/${id}`, historyKnown ? r.occupancyPct : null, null, 'metrics', `resourceHistory.occupancy.${id}.occupancyPct`, { unknownClass: 'resource-log' });
  const laneP90 = historyKnown ? resourceHistory.queues['heavy-lane-any'].p90Minutes : null;
  const devboxPct = historyKnown ? resourceHistory.devboxHeavyPool.occupancyPct : null;
  add('lane-wait-p90-minutes', laneP90, config.laneWaitP90MinutesMax, 'metrics', 'resourceHistory.queues.heavy-lane-any.p90Minutes', { unknownClass: historyKnown && resourceHistory.queues['heavy-lane-any'].count === 0 ? null : 'resource-log' });
  if (historyKnown && resourceHistory.queues['heavy-lane-any'].count === 0) metrics.at(-1).basis = 'no acquired wait samples in the window';
  add('devbox-wait-p90-minutes', historyKnown ? resourceHistory.queues['devbox-cn-any'].p90Minutes : null, null, 'metrics', 'resourceHistory.queues.devbox-cn-any.p90Minutes', { unknownClass: historyKnown && resourceHistory.queues['devbox-cn-any'].count === 0 ? null : 'resource-log' });
  if (historyKnown && resourceHistory.queues['devbox-cn-any'].count === 0) metrics.at(-1).basis = 'no acquired wait samples in the window';
  add('devbox-heavy-pool-occupancy-pct', devboxPct, config.devboxIdlePctMin, 'metrics', 'resourceHistory.devboxHeavyPool.occupancyPct', { unknownClass: historyKnown && resourceHistory.devboxHeavyPool.hosts.length ? 'devbox-capacity' : 'resource-log' });
  if (resourceHistory) metrics.at(-1).basis = resourceHistory.devboxHeavyPool.coverageBasis;
  if (laneP90 > (config.laneWaitP90MinutesMax ?? 15) && devboxPct != null && devboxPct < (config.devboxIdlePctMin ?? 50)) {
    const top = resourceHistory.topMiniProjects;
    const recommendation = 'Move portable (non-macOS) build/test/render steps to res wait-pool devbox-cn; remote steps take no mini locks or heavy-check. Keep macOS-only steps local.';
    const finding = { id: 'lane-devbox-imbalance', class: 'lane-devbox-imbalance', scriptOnly: true,
      value: `mini lane wait p90 ${round(laneP90)} min; devbox heavy-pool occupancy ${round(devboxPct)}%; top mini holders: ${top.map(p => `${p.project} (${round(p.occupiedMinutes)} claim-min)`).join(', ') || 'UNKNOWN'}; ${recommendation}`,
      threshold: `p90 > ${config.laneWaitP90MinutesMax ?? 15} min AND occupancy < ${config.devboxIdlePctMin ?? 50}%`, comparison: 'combined', status: 'FINDING',
      laneWaitP90Minutes: laneP90, devboxOccupancyPct: devboxPct,
      evidence: [pointer('metrics', 'resourceHistory.queues.heavy-lane-any.p90Minutes'), historyPointer('topMiniProjects'), historyPointer('devboxHeavyPool'), pointer('resourceRegistry', '')], recommendation,
      items: top.map(p => ({ name: `${p.project} (${round(p.occupiedMinutes)} claim-min)`, project: p.project, owner: ownerFor(p.project) })) };
    findings.push(finding); metrics.push(finding);
  }
  const accounts = review?.companyHealth;
  if (!Array.isArray(accounts) || !accounts.length) markUnknown('company-expiry', 'review', 'companyHealth');
  for (const [index, a] of (accounts ?? []).entries()) {
    add(`sso-expiry-hours/${a.name}`, finite(a.ssoExpiresAt) ? (a.ssoExpiresAt - now) / 3600000 : null, config.expiryWarningHours, 'review', `companyHealth.${index}.ssoExpiresAt`, { comparison: 'at-or-below', unknownClass: 'company-sso-expiry' });
    metrics.at(-1).item = { name: a.name, kind: a.kind ?? null, sampledAt: a.sampledAt ?? null, expiresAt: a.ssoExpiresAt ?? null };
    // Daily reset is routine replenishment. Only nonrenewing quota entitlement expiry is actionable.
    add(`quota-expiry-hours/${a.name}`, finite(a.quotaExpiresAt) ? (a.quotaExpiresAt - now) / 3600000 : null, config.expiryWarningHours, 'review', `companyHealth.${index}.quotaExpiresAt`, { comparison: 'at-or-below', unknownClass: 'company-quota-expiry' });
    metrics.at(-1).item = { name: a.name, kind: a.kind ?? null, sampledAt: a.sampledAt ?? null, expiresAt: a.quotaExpiresAt ?? null };
  }
  for (const metric of metrics.filter(m => m.item)) {
    const finding = findings.find(f => f.id === metric.id); if (finding) finding.item = metric.item;
  }
  if (review?.quota?.traeReconciliation?.status === 'UNKNOWN') markUnknown('trae-cost-reconciliation', 'review', 'quota.traeReconciliation');
  if (Array.isArray(review?.overdueQuestions)) {
    add('overdue-questions', review.overdueQuestions.length, config.overdueQuestionsMax, 'review', 'overdueQuestions', {comparison: 'above'});
    if (findings.at(-1)?.id === 'overdue-questions') findings.at(-1).items = review.overdueQuestions.map(q =>
      ({ name: q.name ?? q.questionId, owner: q.owner ?? null, project: q.project ?? null }));
  }
  if (review?.catalog) add('catalog-changes', review.catalog.status === 'UNKNOWN' ? null : (review.catalog.codexAdded?.length ?? 0) + (review.catalog.codexRemoved?.length ?? 0), config.catalogChangesMax, 'review', 'catalog', {comparison: 'above'});
  if (usage === null) markUnknown('orchestrator-usage', 'usage', 'orchestrators');
  if (usage) {
    if (!Array.isArray(usage.orchestrators)) markUnknown('orchestrator-usage', 'usage', 'orchestrators');
    const activeIds = nightlyRecipients(review, agents, roster).map(r => r.owner).filter(fullSessionId);
    for (const o of Array.isArray(usage.orchestrators) ? usage.orchestrators : []) {
      // The collector now supplies the session ID. Older snapshots only have the job ID;
      // expand a legacy prefix against current recipients, never historical aliases or titles.
      const raw = o.sessionId ?? o.id;
      const legacy = o.sessionId == null && typeof raw === 'string' && /^[0-9a-f]{8}$/i.test(raw);
      const identity = legacy ? normalizeOwners([{owner: raw}], activeIds)[0] : {owner: raw};
      const retired = retiredOrchestratorTitle(o.name);
      const owner = !retired && fullSessionId(identity.owner) ? identity.owner : null;
      const ownerResolution = owner ? undefined : retired ? 'retired usage owner'
        : identity.ownerResolution === 'ambiguous' ? 'ambiguous usage owner' : 'unmatched usage owner';
      for (const [key, limit] of entries(config.orchestratorUsage))
        add(`usage-${key}/${o.name}`, finite(o[key]) ? o[key] : null, limit, 'usage', 'orchestrators', {owner, ownerResolution, comparison: 'above', unknownClass: 'orchestrator-usage'});
    }
  }
  const newUnknownClasses = [...unknown.keys()].filter(c => !previousUnknownClasses.includes(c)).sort();
  add('new-unknown-classes', newUnknownClasses.length, config.newUnknownClassesMax, 'review', 'UNKNOWN', { comparison: 'above' });
  if (findings.at(-1)?.id === 'new-unknown-classes') {
    const finding = findings.at(-1);
    finding.classes = newUnknownClasses;
    finding.evidence = [...new Set(newUnknownClasses.flatMap(c => [...unknown.get(c)]))];
  }
  const weekly = new Date(`${day}T12:00:00`).getDay() === config.weeklyDay;
  if (weekly) findings.push(...weeklyReviewFindings(day, Object.values(evidence), nightlyRecipients(review, agents, roster)));
  return { schema: 1, day, collectedAt: now, metrics, findings, resourceHistory, unknownClasses: [...unknown.keys()].sort(), newUnknownClasses, weekly, needsModel: findings.some(f => !f.scriptOnly) };
}

export function metricTable(result) {
  const lines = ['| Metric | Value | Threshold | Status |', '|---|---|---|---|'];
  const reportFirst = new Set(['rules-acks-skipped', 'rules-version-age-hours', 'resource-over-gate-hours', 'resource-longest-over-gate-minutes']);
  const priority = r => r.status === 'FINDING' ? 0 : reportFirst.has(r.id) ? 1 : r.status === 'UNKNOWN' ? 2 : 3;
  const ordered = [...result.metrics].sort((a, b) => priority(a) - priority(b));
  for (const r of ordered.slice(0, 37)) {
    const samples = r.sampleCount === undefined ? '' : ` (${r.sampleCount ?? 'UNKNOWN'} samples)`;
    const value = esc(round(r.value) ?? r.value);
    const threshold = r.comparison === 'observe' ? 'observe' : r.comparison === 'combined' ? r.threshold : `${r.comparison} ${r.threshold}`;
    lines.push(`| ${esc(r.id)} | ${value}${samples} | ${esc(threshold)} | ${r.status} |`);
  }
  if (ordered.length > 37) lines.push(`| Additional metrics | ${ordered.length - 37}; see metrics.json | observe | recorded |`);
  return lines.join('\n');
}

export function nightlyBrief(result, attemptDir) {
  result = { ...result, findings: result.findings.filter(f => !f.scriptOnly) };
  return `Nightly review ${result.day}. Analyze only the following triggered findings and their evidence paths. Explain causes and propose concrete owner actions. Missing evidence remains UNKNOWN. Use full owner IDs from the findings when available. Findings without owner, project, items or ownerResolution are global: propose their actions only to 全局规则主对话. Do not propose actions for analysisOnly findings or unresolved ownership (ownerResolution), or mix rules-wide and project work in a single action. No source edits, commits, push, policy changes, cleanup, logins, messaging or delegation. Write a concise analysis to ${attemptDir}/report.md and ${attemptDir}/notify.json as {"actions":[{"orchestrator":"<exact name or owner>","findingIds":["<id>"],"text":"<action>"}],"decisions":[{"id":"<id>","question":"<Chinese question>","options":[{"label":"<label>","description":"<effect>"}],"recommended":0,"default":"不回答则保持现状"}]}. For a weekly action, copy the scoped finding ID and use its exact owner as orchestrator. Cite an evidence path listed for that finding (optionally with #field). Use a project from its projects list; if that list is empty, omit project and propose only work attributable to the exact owner from the evidence. Decisions require 2–4 options, recommendation, and an explicit default. No action is authorized by a proposal.\n${JSON.stringify(result.findings, null, 2)}\n`;
}

export function nightlyReport(result, analysis = '') {
  return `# Nightly routing review — ${result.day}\n\n## Summary\n\n${result.findings.length} findings; model ${result.needsModel ? 'requested' : 'skipped'}. Full numbers and evidence pointers: ${result.day}.metrics.json.\n\n## Metrics\n\n${metricTable(result)}\n\n## Findings\n\n${result.findings.length ? result.findings.map(f => `- ${f.id}: ${esc(f.value)}; evidence ${f.evidence.join(', ')}`).join('\n') : 'None.'}${analysis ? `\n\n## Model analysis\n\n${analysis.trim()}` : ''}\n`;
}
