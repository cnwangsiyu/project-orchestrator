#!/usr/bin/env node
// quota: Claude's, every Codex account's and TTADK's daily token usage side by side, and the quota lean that route.mjs applies.
//
//   quota [--fresh] [--json]
//
// Claude comes from `claude -p /usage`; Codex from each account's hub (`codex-worker.mjs --account <name> usage`) for
// every profile in ~/.claude/orchestrator/_shared/codex-accounts.json (`main` without it), with its reset cards. Each
// window shows its used share, reset and projection at reset (from the recent burn rate when there is one). TTADK's
// daily number comes from the LLMBox dashboard API, read best-effort in lib/state.mjs. The lean
// lines come from lib/state.mjs, where all quota policy lives. Readings are cached for 10 minutes in
// ~/.claude/orchestrator/_shared/quota.json and shared by every orchestrator; --fresh re-reads everything.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { readRoutingAccount, readState, readProfiles, analyze, leanLines, winState, weekly, fmt, fmtAgo, POLICY, SHARED } from './lib/state.mjs';
import { PERSONAL_PRIORITY_FILE, personalPriorityWindow } from './lib/pipeline/personal-priority.mjs';
import { probeHub } from './lib/hub-state.mjs';
import { hubCodeWarning, readHubLiveCode } from './lib/hub-revision.mjs';
import { runningWorkers } from './lib/running-workers.mjs';
import { addClaudeWorkers } from './lib/claude-workers.mjs';
import { notifyMonitorFailure } from './lib/monitor-notify.mjs';
import { readQuotaWarnings, checkQuotaWarnings } from './lib/worker-quota-warnings.mjs';
import { readQuotaRefreshState } from './lib/worker-quota-refresh.mjs';
import { readEventHistory } from './lib/worker-events.mjs';
import { probeBrowserRuntime } from './lib/browser-runtime.mjs';
import { reportCompanyLoginToolProblems } from './lib/company-login-monitor.mjs';
import { MODELHUB_LIMITS } from './lib/modelhub-rate.mjs';
import { reportCodexLoginExpired } from './lib/codex-quota.mjs';
import { switchLine } from './lib/worker-providers.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: quota [--fresh] [--json] [--running]');
  process.exit(0);
}
let profiles = {}; try { profiles = readProfiles(); } catch {}
const running = await runningWorkers({ profiles, reconcileHub: args.includes('--running') });
if (args.includes('--running')) await addClaudeWorkers(running);
running.truncated = readEventHistory().filter(row => row.event === 'truncated').map(({ account, thread, turn, name, status, reason, leases, continuation, t }) =>
  ({ account, thread, turn, name, status, reason, leases, continuation, t }));
try { checkQuotaWarnings(); running.quotaWarnings = readQuotaWarnings(); running.quotaRefresh = readQuotaRefreshState(); }
catch (error) { running.quotaWarningError = error.message; }
if (args.includes('--running')) {
  if (args.includes('--json')) console.log(JSON.stringify(running));
  else {
    const localTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const checkedAt = Date.now();
    for (const [account, threads] of Object.entries(running.byAccount)) {
      const waiting = threads.filter(row => row.attention).length, idle = threads.filter(row => row.state === 'idle').length;
      console.log(`${account}: ${threads.length - waiting - idle} turns running${idle ? `, ${idle} idle` : ''}${waiting ? `, ${waiting} waiting for the user` : ''}`);
      for (const row of threads) console.log(`  ${row.followerCommand === 'exec' ? 'exec' : row.thread ?? '-'}${row.name ? ` name=${row.name}` : ''} owner=${row.owner ?? '?'} model=${row.model ?? '?'} effort=${row.effort ?? '?'} project=${row.project ?? '?'} task=${row.task ?? '?'} started=${new Date(row.startedAt).toISOString()}; last activity ${Math.max(0, Math.floor((checkedAt - row.lastActivityAt) / 60000))} min ago (${localTime.format(row.lastActivityAt)})${row.finishedNotExited ? `; FINISHED-NOT-EXITED ${Math.floor(row.finishedNotExited.inactiveMs / 60000)} min; cleanup: ${row.finishedNotExited.retireCommand}` : ''}${['queued', 'waiting'].includes(row.queue?.state) ? `; QUEUED position=${row.queue.position ?? '?'}${row.queue.modelQuotaLowPriority ? ' low-priority' : ''}` : ''}${row.queueStalled ? `; ${row.queueStalled}` : ''}${row.attention ? `; NEEDS ATTENTION: ${row.attention}` : ''}${row.state === 'idle' ? '; IDLE' : ''}`);
    }
    if (running.claudeWorkers.state !== 'ok') console.error(`UNKNOWN claude: ${running.claudeWorkers.reason}`);
    for (const row of running.unresolved) console.error(`UNKNOWN ${row.account}/${row.thread}: ${row.reason}`);
    for (const bucket of Object.values(running.quotaWarnings?.buckets ?? {})) console.error(
      `quota-warning ${bucket.account}${bucket.model ? '/' + bucket.model : ''}: ${bucket.used}/${bucket.limit}; reset=${new Date(bucket.resetsAt).toISOString()}; sampled=${new Date(bucket.sampledAt).toISOString()}; notified=${JSON.stringify(bucket.notices)}`);
    if (running.quotaWarningError) console.error(`quota-warning UNKNOWN: ${running.quotaWarningError}`);
    if (running.quotaRefresh?.status) console.error(`[quota-warning] refresh=${running.quotaRefresh.status}; consecutive failures=${running.quotaRefresh.consecutiveFailures ?? 0}; last attempt=${running.quotaRefresh.lastAttempt ? new Date(running.quotaRefresh.lastAttempt).toISOString() : 'none'}`);
    for (const row of running.truncated) console.error(`TRUNCATED ${row.account}/${row.thread} turn=${row.turn}: ${row.reason}; leases=${row.leases?.map(lease => lease.id).join(', ') || 'none'}; continue: ${row.continuation}`);
  }
  // Pipes write asynchronously. Exiting before the callbacks can cut a large
  // JSON response at the pipe buffer boundary, leaving the board no sample.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise((resolve, reject) =>
    stream.write('', error => error ? reject(error) : resolve()))));
  process.exit(0);
}
const hubCheckedAt = Date.now(), liveHubCode = readHubLiveCode(os.homedir());
const hubs = await Promise.all(Object.entries(profiles).map(([account, profile]) => probeHub({ home: os.homedir(), account, hub: profile.hub, live: liveHubCode })));
for (const hub of hubs.filter(h => h.state !== 'up')) try {
  const result = notifyMonitorFailure(`hub/${hub.account}/${hub.state}`, { event: hub.state === 'down' ? 'failed' : 'stalled' });
  if (result.unknown) console.error(`Monitoring notification UNKNOWN: ${result.unknown}`);
} catch { console.error(`Monitoring event NOT RECORDED: hub/${hub.account}`); }
const upHubs = new Set(hubs.filter(hub => hub.state === 'up').map(hub => hub.account));
let data = readState({ fresh: args.includes('--fresh'),
  recoveredHub: (account, checkedAt) => checkedAt < hubCheckedAt && upHubs.has(account.name) });
reportCompanyLoginToolProblems((data.codexAccounts ?? []).filter(a => a.companyLoginProblem)
  .map(a => ({ account: a.name, kind: a.kind, problem: a.companyLoginProblem })));
data = { ...data, codexAccounts: data.codexAccounts?.map(account => {
  const hub = hubs.find(h => h.account === account.name);
  return { ...account, usageLive: account.live, hubState: hub?.state ?? (account.live ? 'up' : 'down'),
    live: hub ? hub.state !== 'down' : account.live, active: running.byAccount[account.name]?.length ?? 0 };
}) };
try { checkQuotaWarnings({ data }); running.quotaWarnings = readQuotaWarnings(); }
catch (error) { running.quotaWarningError = error.message; }
try {
  const raw = JSON.parse(fs.readFileSync(path.join(process.env.RULES_SHARED || SHARED, PERSONAL_PRIORITY_FILE), 'utf8'));
  const window = personalPriorityWindow(raw, data.codexAccounts?.filter(a => (a.kind ?? 'chatgpt') === 'chatgpt').map(a => a.name) ?? []);
  if (window && !window.revoked) data.personalPriority = window;
  else delete data.personalPriority;
} catch { delete data.personalPriority; } // Retired, missing or invalid windows impose no preference.
const st = analyze(data);
for (const r of st.codex.rows) if (r.a.loginState === 'expired') reportCodexLoginExpired(r.a.name);
const lean = leanLines(st, data);
// Runtime installation is independent of the ten-minute usage cache. Report
// each Codex browser account's current local fact without altering quota state.
const browserReadiness = Object.fromEntries((data.codexAccounts ?? []).filter(a=>['ttadk','chatgpt'].includes(a.kind ?? 'chatgpt'))
  .map(a=>[a.name, probeBrowserRuntime(a.name, profiles[a.name] ?? a)]));
// Tokens as the dashboard shows them: 185M / 500M.
const fmtTokens = (n) => {
  if (n == null || !Number.isFinite(n)) return '?';
  if (n >= 1e9) return `${+(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${+(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}K`;
  return String(n);
};
const modelhub = Object.entries(profiles).filter(([, profile]) => profile.kind === 'modelhub').map(([name, profile]) => {
  const status = readRoutingAccount(name, profile);
  return { name, healthy: status.healthy, reason: status.reason, active: status.active, maxTurns: status.maxTurns, limits: MODELHUB_LIMITS, ...status.modelhub };
});
if (args.includes('--json')) {
  const { codex, claude } = st;
  console.log(JSON.stringify({
    checkedAt: new Date(data.checkedAt).toISOString(), errors: data.errors, stop: st.stop, workerProviders: st.workerProviders, policy: POLICY, hubs, running, browserReadiness,
    claude: { ...claude, windows: data.claude },
    codex: codex.rows.map((r) => ({ name: r.a.name, email: r.a.email ?? null, live: r.a.live, usageLive: r.a.usageLive, plan: r.a.plan ?? null,
      loginState: r.a.loginState ?? null, windows: r.a.windows, week: r.s, spent: r.spent, throttledUntil: r.throttledUntil, unconstrained: r.unconstrained, resets: r.a.resets, cardPlan: r.cp })),
    codexPick: codex.pick?.a.name ?? null, redeem: codex.redeem ? { account: codex.redeem.a.name, card: codex.redeem.cp.card?.id ?? null } : null,
    codexOut: codex.out, underused: codex.underused, frontLoad: codex.frontLoad, overspending: codex.overspending, lean,
    personalPriorityNotices: [],
    modelhub,
    ttadk: codex.ttadk ? { name: codex.ttadk.name, healthy: codex.ttadk.healthy, reason: codex.ttadk.reason,
      loginState: codex.ttadk.companyLogin?.state ?? null, loginProblem: codex.ttadk.companyLoginProblem ?? null, quotaOut: codex.ttadk.quotaOut,
      usage: codex.ttadk.usage, usageError: codex.ttadk.usageError, burn: codex.ttadk.burn } : null,
    trae: codex.trae ? { name: codex.trae.name, healthy: codex.trae.healthy, reason: codex.trae.reason,
      loginState: codex.trae.companyLogin?.state ?? null, loginProblem: codex.trae.companyLoginProblem ?? null, quota: codex.trae.quota,
      planQuota: codex.trae.planQuota, quotaError: codex.trae.quotaError, load: codex.trae.load, queue: codex.trae.queue } : null,
  }));
  process.exit(0);
}

const row = (vendor, tag, w, s, extra = '') => console.log(`  ${vendor.padEnd(7)}${`${tag}${w.label}`.padEnd(34)}${String(w.used).padStart(3)}% used  resets ${fmt(w.resetsAt)}`
  + `${s?.projected != null ? `  → ${s.projected}% at reset (${s.basis})` : ''}${w.scoped ? '  (one model only)' : ''}${extra}`);
console.log(`quota (read ${fmt(data.checkedAt)}, ${Math.round((Date.now() - data.checkedAt) / 60000)}m ago)`);
if (st.workerProviders) console.log(`  ${switchLine(st.workerProviders)}`);
for (const runtime of Object.values(browserReadiness)) console.log(`  browser ${runtime.ready ? 'READY' : 'UNAVAILABLE'}: ${runtime.why}`);
const cw = weekly(data.claude);
for (const w of data.claude ?? []) row('claude', '', w, w === cw ? st.claude.week : winState(w, null));
if (!data.claude) console.log(`  claude unavailable: ${data.errors.claude ?? 'unknown error'}`);
for (const hub of hubs) {
  console.log(`  hub    ${hub.account}: ${hub.state}; supervisor=${hub.supervisor?.mode ?? 'UNKNOWN'}; ${running.byAccount[hub.account]?.length ?? 0} turns running; loaded=${hub.code.loadedRevision ?? 'UNKNOWN'} dispatch=${hub.code.dispatchRevision ?? 'UNKNOWN'} live=${hub.code.liveRevision ?? 'UNKNOWN'}`);
  const warning = hubCodeWarning(hub.account, hub.code);
  if (warning) console.log(`    WARNING: ${warning}`);
}
for (const row of running.unresolved) console.log(`  running UNKNOWN ${row.account}/${row.thread}: ${row.reason}`);
for (const r of st.codex.rows) {
  const tag = `${r.a.name}${r.a.email ? ` ${r.a.email}` : ''} `;
  if (!r.a.windows) { console.log(`  codex  ${tag}unavailable (${r.a.error ?? '?'})`); continue; }
  if (r.unconstrained) console.log(`  codex  ${tag}no limit windows (unconstrained)`);
  const ww = weekly(r.a.windows);
  for (const w of r.a.windows) row('codex', tag, w, w === ww ? r.s : null, r.a.usageLive ? '' : `  [usage reading from ${fmtAgo(r.a.seenAt)}]`);
  if (r.a.resets) console.log(`  codex  ${tag}reset cards: ${r.a.resets.count}${r.a.resets.credits.length ? ` (expire ${r.a.resets.credits.map((c) => fmt(c.expiresAt)).join(', ')})` : ''}`);
}
if (!data.codexAccounts) console.log(`  codex  unavailable: ${data.errors.codex ?? 'unknown error'}`);
for (const lane of modelhub) {
  const { limits, lastMinute, today } = lane;
  console.log(`  codex  ${lane.name} (ModelHub): ${lane.healthy ? 'healthy' : lane.reason}; ${lane.active}/${lane.maxTurns} turns running`);
  if (limits) console.log(`    limits ${limits.qpm} QPM / ${fmtTokens(limits.tpm)} TPM; paced at ${limits.pacedQpm} QPM / ${fmtTokens(limits.pacedTpm)} TPM`);
  if (lastMinute) console.log(`    last minute ${lastMinute.requests} requests, ${fmtTokens(lastMinute.input)} input tokens including cached`);
  if (today) console.log(`    today (UTC) ${fmtTokens(today.input)} input, ${fmtTokens(today.cached)} cached, ${fmtTokens(today.output)} output tokens`);
}
const TTA = st.codex.ttadk;
if (TTA) console.log(`  codex  ${TTA.name} (TTADK gateway): ${TTA.healthy ? 'healthy' : `unavailable — ${TTA.reason}`}; hub ${hubs.find(h => h.account === TTA.name)?.state ?? (TTA.live ? 'up' : 'down')}; ${TTA.active} turns running; browser ${TTA.browser ? 'ready' : 'not set up'}; web search ${TTA.search ? (TTA.searchLive ? 'ready (proxy up)' : 'ready (proxy starts on demand)') : 'not set up (rerun ttadk-setup)'}${TTA.ssoLeftH != null ? `; SSO ${Math.round(TTA.ssoLeftH)}h left` : ''}; models ${TTA.models.join(', ')}`);
// TTADK's own daily quota (LLMBox dashboard API), when the token read worked; the lean warns at 80%.
const TU = TTA?.usage;
if (TU?.utilization != null) console.log(`  ttadk  ${'day'.padEnd(34)}${String(Math.round(TU.utilization)).padStart(3)}% used (${fmtTokens(TU.used)} / ${fmtTokens(TU.limit)})  resets ${fmt(TU.resetsAt)}`);
else if (TTA?.usageError) console.log(`  ttadk  ${'day'.padEnd(34)}usage unavailable — ${TTA.usageError}`);
const TRA = st.codex.trae;
if (TRA) console.log(`  codex  ${TRA.name} (TRAE CLI, company balancing/fallback): ${TRA.healthy ? 'healthy' : `unavailable — ${TRA.reason}`}; hub ${hubs.find(h => h.account === TRA.name)?.state ?? (TRA.live ? 'up' : 'down')}; ${TRA.active} turns running; models ${TRA.models.join(', ')}`);
// TRAE's own quota (user-approved 2026-11-13): one daily bucket per model, plus the weekly pool. A depleted bucket only
// puts that model in TRAE's low-priority queue; it changes no routing.
const TRQ = TRA?.quota;
if (TRA?.planQuota) console.log(`  trae   ${TRA.reason}`);
else if (TRQ) {
  for (const [model, q] of Object.entries(TRQ.daily ?? {})) {
    const pct = q.used != null && q.limit ? Math.round((q.used / q.limit) * 100) : q.used ?? '?';
    console.log(`  trae   ${`${model} day`.padEnd(34)}${String(pct).padStart(3)}% used (${q.used ?? '?'}/${q.limit ?? '?'})${q.depleted ? ` — low-priority queue until ${fmt(q.resetsAt)}` : q.resetsAt ? `  resets ${fmt(q.resetsAt)}` : ''}`);
  }
  const w = TRQ.weekly;
  if (w) {
    const pct = w.used != null && w.limit ? Math.round((w.used / w.limit) * 100) : '?';
    console.log(`  trae   ${'week'.padEnd(34)}${String(pct).padStart(3)}% used (${w.used ?? '?'} / ${w.limit ?? '?'})  resets ${fmt(w.resetsAt)}`);
  }
} else if (TRA?.quotaError) console.log(`  trae   ${'quota'.padEnd(34)}unavailable — ${TRA.quotaError}`);
for (const [model, l] of Object.entries(TRA?.load ?? {})) console.log(`  trae   ${model} load ${l.percent}% (${Math.round(l.ageMin)}m ago)`);
for (const [family, q] of Object.entries(TRA?.queue ?? {})) console.log(`  trae   ${family} queue ${q.position ?? '?'} (${q.state}, ${Math.round(q.ageMin)}m ago)${q.lowPriority === true ? ' — low priority' : ''}${q.high ? `; position ${q.high.position} seen in last 30m` : ''}`);
if (TRA && !Object.keys(TRA.load).length) console.log('  trae   load unknown (missing or older than 30m)');
if (TRA && !Object.keys(TRA.queue).length) console.log('  trae   queue unknown (missing or older than 30m)');
console.log(`budget: claude ${st.claude.status} (now: spare ≤${st.claude.spareLine}%, cap ${st.claude.cap}%, ${st.claude.reserve ?? '?'}% kept for orchestration until the reset); `
  + `codex ${st.codex.off ? 'off' : st.codex.exclusiveWait ? '→ wait for personal capacity' : st.codex.out ? 'out' : st.codex.rotate ? `→ rotate ${st.codex.rotate.map((r) => r.a.name).join('/')}` : st.codex.pick ? `→ ${st.codex.pick.a.name}` : st.codex.redeem ? `→ ask the user (card) before redeeming on ${st.codex.redeem.a.name}` : 'unreadable'}${st.codex.underused ? ', underused' : ''}${st.codex.overspending ? ', overspending' : ''}`
  + `${st.codex.cardsHeld && !st.codex.off ? `, ${st.codex.cardsHeld} reset card(s)` : ''}`);
for (const l of st.workerProviders ? lean.slice(1) : lean) console.log(`lean: ${l}`);
