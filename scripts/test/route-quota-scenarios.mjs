#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Regression tests for route.mjs: daily quota, ETA choice, reset history, company balancing and background lanes. The shared cases and rules are in helpers/route-scenarios-base.mjs. Run after any routing change:
//   node scripts/test/run-all.mjs --on devbox --files route-scenarios.mjs,route-models-scenarios.mjs,route-quota-scenarios.mjs,route-guards-scenarios.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseRouteJSON } from './helpers/route-fixture.mjs';
import { clock, ROUTE, tmp, now, h, cl, acc, tt, tr, S, run, finish } from './helpers/route-scenarios-base.mjs';

let fail = 0;
// TRAE's per-model daily high-priority quota and weekly pool (user-approved 2026-11-13): a depleted bucket only moves
// that model into TRAE's low-priority queue; new dispatches prefer comparable GPT quota, then eligible fallbacks.
{
  const { traeQuota, analyze, leanLines } = await import('../lib/state.mjs');
  const sec = 1_800_000_000, day = 86400;
  const q = traeQuota({
    dailyUsage: [
      { quotaKey: 'gpt_6_1', quotaLimit: '80', quotaUsed: '80', quotaRemaining: '0', usagePercent: 100, isDepleted: true, periodStart: sec, resetTime: sec + 6 * 3600 },
      { quotaKey: 'gpt_6_astra', quotaLimit: '40', quotaUsed: '10', quotaRemaining: '30', isDepleted: false, resetTime: sec + 6 * 3600 },
      { quotaKey: 'gpt_6', quotaLimit: '10', quotaUsed: '4' },
    ],
    usage: { usage_percent: 50, quota_remaining: '1000', quota_limit: '2000', is_depleted: false, reset_time: sec + day },
    modelQuotas: { 'gpt-6.1-sol': 'gpt_6_1', 'gpt-6-astra': 'gpt_6_astra', 'seed-evolving': null },
  });
  const noModel = traeQuota({ dailyUsage: [{ quotaKey: 'gpt_6_1', quotaLimit: '10', quotaUsed: '10', quotaRemaining: '0', isDepleted: true }] });
  const cases = [
    [q.daily['gpt-6.1-sol'].depleted, true], [q.daily['gpt-6.1-sol'].used, 80], [q.daily['gpt-6.1-sol'].limit, 80],
    [q.daily['gpt-6.1-sol'].remaining, 0], [q.daily['gpt-6.1-sol'].resetsAt, (sec + 6 * 3600) * 1000], [q.daily['gpt-6.1-sol'].quotaKey, 'gpt_6_1'],
    [q.daily['gpt-6-astra'].depleted, false], [q.daily['gpt-6-astra'].remaining, 30],
    [q.daily.gpt_6, undefined], // Explicit Astra mapping wins over the fallback alias.
    [q.weekly.used, 1000], [q.weekly.limit, 2000], [q.weekly.remaining, 1000], [q.weekly.depleted, false], [q.weekly.resetsAt, (sec + day) * 1000],
    [noModel.daily['gpt-6.1-sol'].depleted, true], [noModel.weekly, null],
    [traeQuota({ dailyUsage: [], usage: null }), null], [traeQuota({}), null], [traeQuota(null), null], [traeQuota('nope'), null],
  ];
  const bucket = (used, extra = {}) => ({ used, limit: 100, remaining: 100 - used, depleted: used >= 100, resetsAt: now + 6 * h, ...extra });
  const quota = { daily: { 'gpt-6.1-sol': bucket(100), 'gpt-6-astra': bucket(20) }, weekly: null };
  const qh = fs.mkdtempSync(path.join(tmp, 'trae-quota-'));
  const data = { claude: cl(10, 120), codexAccounts: [acc('main', 20, 120), tr({ home: qh, quota })] };
  // Priority alternatives beat this measured slow Sol lane. Depletion alone is no longer evidence of a wait.
  fs.writeFileSync(path.join(qh, 'lane-state.json'), JSON.stringify({
    'gpt-6.1-sol': { t: now, state: 'queued', position: 500, drainPerMin: 0.5 },
  }));
  process.env.TRAE_PROBE = '0';
  const st = analyze(data);
  const lean = leanLines(st, data).join('\n');
  delete process.env.TRAE_PROBE;
  S.traeQuota = { claude: cl(10, 120), codex: [acc('main', 20, 120), tr({ home: qh, quota })] };
  const ro = parseRouteJSON(run('traeQuota', ['implement', '--stakes', 'high']));
  cases.push(
    [lean.includes("TRAE gpt-6.1-sol's daily high-priority quota is used up"), true],
    [ro.pick?.model, 'gpt-6-astra'], [ro.pick?.account, 'trae'],
    [ro.why.some((n) => /ETA:.*company.*gpt-6-astra/.test(n)), true],
    [ro.needsUserOK.length, 0], [ro.failures, 0],
  );
  const ids = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'deepseek-v4.1-flash', 'deepseek-v4-pro'];
  const hot = (...models) => ({ load: Object.fromEntries(models.map(model => [model, { percent: 130, t: now }])) });
  const scenario = (name, daily, extra = {}) => {
    S[name] = { claude: cl(10, 120), codex: [acc('main', 20, 120), tr({ home: qh, models: ids,
      modelIds: Object.fromEntries(ids.map((m) => [m, m.toUpperCase()])), quota: daily == null ? null : { daily, weekly: null }, ...extra })] };
  };
  scenario('quotaAstra', quota.daily);
  scenario('quotaPreferred', { ...quota.daily, 'gpt-5.6-sol': bucket(10) });
  scenario('quota56Depleted', { ...quota.daily, 'gpt-5.6-sol': bucket(100) }, hot('gpt-5.6-sol'));
  scenario('quota56Expired', { ...quota.daily, 'gpt-5.6-sol': bucket(10, { resetsAt: now - 1 }) });
  scenario('quotaBoth', { ...quota.daily, 'gpt-6-astra': bucket(100), 'gpt-5.6-sol': bucket(10) }, hot('gpt-6.1-sol', 'gpt-6-astra'));
  scenario('quotaHardUnknown', S.quotaBoth.codex.at(-1).quota.daily,
    { home: fs.mkdtempSync(path.join(tmp, 'quota-hard-unknown-')), ...hot('gpt-6.1-sol', 'gpt-6-astra') });
  scenario('quotaMissing', null, hot('gpt-5.6-sol'));
  scenario('quotaMissingModel', { 'gpt-6-astra': bucket(100) }, hot('gpt-5.6-sol'));
  scenario('quotaUnknownAstra', { 'gpt-6.1-sol': bucket(100) });
  scenario('quotaBusy', quota.daily, { active: 1000 });
  scenario('quotaAllBusy', { ...quota.daily, 'gpt-6-astra': bucket(100) }, { models: ['gpt-6.1-sol', 'gpt-6-astra'], ...hot('gpt-6.1-sol', 'gpt-6-astra') });
  scenario('quota80', { 'gpt-6.1-sol': bucket(80) });
  scenario('quota79', { 'gpt-6.1-sol': bucket(79) });
  scenario('quotaNoLimit', { 'gpt-6.1-sol': bucket(80, { limit: null }) });
  scenario('quotaNoReset', { 'gpt-6.1-sol': bucket(80, { resetsAt: null }) });
  scenario('quotaChosen80', { 'gpt-6.1-sol': bucket(100), 'gpt-6-astra': bucket(80) });
  scenario('quotaFallbackBusy', { ...quota.daily, 'deepseek-v4.1-flash': bucket(100) });
  scenario('quotaNoAstra', quota.daily, { models: ids.filter((m) => m !== 'gpt-6-astra') });
  scenario('quotaSecondFallback', { ...quota.daily, 'gpt-6-astra': bucket(100), 'deepseek-v4.1-flash': bucket(100) });
  scenario('quotaExpiredSol', { ...quota.daily, 'gpt-6.1-sol': bucket(100, { resetsAt: now - 1 }) }, hot('gpt-5.6-sol'));
  scenario('quotaExpiredAstra', { ...quota.daily, 'gpt-6-astra': bucket(20, { resetsAt: now - 1 }) });
  scenario('quotaExpiredFallback', { 'gpt-6.1-sol': bucket(100), 'deepseek-v4.1-flash': bucket(100, { resetsAt: now - 1 }) });
  const pausedHome = fs.mkdtempSync(path.join(tmp, 'quota-astra-paused-'));
  const { noteFailure } = await import('../lib/trae-health.mjs');
  noteFailure(pausedHome, '-32600: model `gpt-6-astra` is unavailable because its metadata could not be resolved', now, 'gpt-6-astra');
  scenario('quotaPausedAstra', quota.daily, { home: pausedHome, ...hot('gpt-6.1-sol') });
  const paused56Home = fs.mkdtempSync(path.join(tmp, 'quota-56-paused-'));
  noteFailure(paused56Home, '-32600: model `gpt-5.6-sol` is unavailable because its metadata could not be resolved', now, 'gpt-5.6-sol');
  scenario('quota56Paused', S.quotaPreferred.codex.at(-1).quota.daily, { home: paused56Home });
  S.quotaTT = { ...S.quotaAstra, codex: [tt({ usage: { used: 80, limit: 100, utilization: 80, resetsAt: now + 6 * h } }), ...S.quotaAstra.codex] };
  const route = (sc, args = ['implement']) => parseRouteJSON(run(sc, args));
  const note = (r, re) => r.allNotes.some((n) => re.test(n));
  for (const [sc, args, want] of [
    ['quotaAstra', ['implement'], 'gpt-6-astra'],
    // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”.
    ['quotaPreferred', ['implement'], 'gpt-5.6-sol'],
    ['quotaPreferred', ['implement', '--failures', '1'], 'gpt-6-astra'],
    ['quotaPreferred', ['implement', '--stakes', 'high'], 'gpt-6-astra'],
    ['quotaPreferred', ['review'], 'gpt-5.6-sol'],
    ['quotaPreferred', ['review-high'], 'gpt-6-astra'],
    ['quotaPreferred', ['build-run'], 'gpt-5.6-sol'],
    ['quotaPreferred', ['image-read'], 'gpt-6-astra'], // 5.6-Sol vision is not qualified
    ['quotaPreferred', ['implement', '--security'], 'deepseek-v4.1-flash'],
    ['quotaPreferred', ['implement', '--exclude-model', 'gpt-5.6-sol'], 'gpt-6-astra'],
    ['quota56Depleted', ['implement'], 'gpt-6-astra'],
    ['quota56Expired', ['implement'], 'gpt-6-astra'],
    ['quota56Paused', ['implement'], 'gpt-6-astra'],
    // User 2026-12-07: “算服务不了” for depleted Sol with a long queue; use priority 5.6 next.
    ['quotaBoth', ['implement'], 'gpt-5.6-sol'],
    ['quotaBoth', ['implement', '--failures', '4'], undefined], // Availability fallbacks do not become retry rungs.
    // Low-priority capacity keeps the hard floor, even without a confirmed ETA.
    ['quotaBoth', ['implement-hard'], ['gpt-6.1-sol', 'gpt-6-astra']],
    ['quotaBoth', ['lookup'], 'deepseek-v4.1-flash'],
    ['quotaBoth', ['extract'], 'deepseek-v4.1-flash'],
    ['quotaBoth', ['draft'], 'deepseek-v4.1-flash'],
    ['quotaBoth', ['lookup', '--stakes', 'high'], ['gpt-6.1-sol', 'gpt-6-astra']],
    ['quotaHardUnknown', ['implement-hard'], ['gpt-6.1-sol', 'gpt-6-astra']],
    ['quotaHardUnknown', ['lookup', '--stakes', 'high'], ['gpt-6.1-sol', 'gpt-6-astra']],
    ['quotaBoth', ['implement-hard', '--exclude-model', 'gpt-6-astra'], ['gpt-6.1-sol']],
    ['quotaBoth', ['implement-hard', '--exclude-model', 'gpt-6.1-sol'], ['gpt-6-astra']],
    // Retain the escalation floor when the required Sol bucket is depleted.
    // Owner 2026-12-07: a qualified NORMAL queue preserves the Sol escalation floor instead of deferring.
    ['quotaBoth', ['lookup', '--failures', '1'], 'gpt-6.1-sol'],
    ['quotaBoth', ['build-run'], 'gpt-5.6-sol'],
    ['quotaMissing', ['implement'], 'gpt-6.1-sol'],
    ['quotaMissingModel', ['implement'], 'gpt-6.1-sol'], // fresh slow Sol telemetry beats an unknown bucket
    ['quotaUnknownAstra', ['implement'], 'gpt-6.1-sol'],
    ['quotaNoAstra', ['implement'], 'gpt-6.1-sol'],
    ['quotaPausedAstra', ['implement'], 'gpt-6.1-sol'],
    // Owner 2026-12-07: with no serving lane or granted alternative, launch the best qualified company queue.
    ['quotaSecondFallback', ['implement'], 'gpt-6.1-sol'],
    ['quotaAstra', ['implement', '--exclude-model', 'gpt-6-astra'], 'gpt-6.1-sol'],
    ['quotaAstra', ['implement', '--exclude-model', 'gpt'], 'gpt-6.1-sol'],
    ['quotaAstra', ['implement', '--security'], 'deepseek-v4.1-flash'],
    ['quotaAstra', ['implement', '--failures', '1'], 'gpt-6-astra'],
    ['quotaFallbackBusy', ['implement', '--failures', '2'], 'gpt-6-astra'],
    // Owner 2026-12-07: no serving lane or grant; launch the qualified company queue with 20-minute patience.
    ['quotaAllBusy', ['implement'], 'gpt-6.1-sol'],
    ['quotaTT', ['implement'], 'gpt-6.1-sol'], // healthy TTADK remains first
    ['quotaExpiredSol', ['implement'], 'gpt-6-astra'], // expiry does not erase fresh model queue evidence
    ['quotaExpiredAstra', ['implement'], 'gpt-6.1-sol'],
    // Owner 2026-12-07: capacity-only modern Sol remains the first queue rung when no granted alternative exists.
    ['quotaExpiredFallback', ['implement'], 'gpt-6.1-sol'], // The fallback bucket has passed its reset.
  ]) {
    const scarce = Array.isArray(want);
    const r = route(sc, want === undefined || scarce ? [...args,'--exclude-account','main,b,claude'] : args);
    if (scarce) {
      cases.push([r.kind, 'launch', sc], [r.pick?.account, 'trae', sc], [want.includes(r.pick?.model), true, sc],
        [r.deferUntil, null, sc], [r.needsUserOK.length, 0, sc]);
      continue;
    }
    if (want === undefined) {
      cases.push([r.kind, 'defer', sc], [r.pick, null, sc], [r.deferUntil > now, true, sc]);
    }
    if(args.includes('--failures')&&Number(args[args.indexOf('--failures')+1])>0) {
      cases.push([(want === undefined || !!r.pick) && !r.plan.reasons?.some(p=>p.code==='PREVIOUS_ATTEMPT_UNKNOWN'),true,`${sc} first-rung fallback retry`]); continue;
    }
    cases.push([r.pick?.model, want, `${sc} ${args.join(' ')} quality-first model`], [r.failures, args.includes('--failures') ? Number(args[args.indexOf('--failures') + 1]) : 0, `${sc} ${args.join(' ')} failures`]);
  }
  const idle = route('quotaAstra'), busy = route('quotaBusy'), missing = route('quotaMissing');
  for (const sc of ['quotaBoth', 'quotaHardUnknown']) {
    for (const args of [['implement-hard'], ['debug'], ['science'], ['review-high'], ['design'], ['lookup', '--stakes', 'high']]) {
      for (const flags of [[], ['--background']]) {
        const r = route(sc, [...args, ...flags, '--allow-low-priority-queue']);
        const label = `${sc} ${[...args, ...flags].join(' ')}`;
        if(args[0]==='review-high') {cases.push([r.executable,true,`${label} primary launches while independent reviewer remains pending`]);continue;}
        cases.push([['gpt-6.1-sol', 'gpt-6-astra'].includes(r.pick?.model), true, `${label} hard floor`],
          [r.pick?.account, 'trae', `${label} company lane`], [r.needsUserOK.length, 0, `${label} no personal quota`],
          [(r.eta ?? []).every((row) => ['gpt-6.1-sol', 'gpt-6-astra'].includes(row.model)), true, `${label} ETA floor`]);
      }
    }
  }
  cases.push(
    [route('quotaPreferred').pick?.effort, idle.pick?.effort],
    [route('quotaPreferred', ['implement', '--failures', '1']).blocked, false],
    // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”; verify its launch id (#218).
    [route('quotaPreferred').pick?.command.includes('--model GPT-5.6-SOL'), true],
    [route('quotaPreferred', ['lookup']).pick?.command.includes('-m DEEPSEEK-V4.1-FLASH'), true],
    [route('quotaPreferred', ['implement', '--failures', '1']).allNotes.some((n) => /rework thread rule.*continued original thread because/.test(n)), true],
    [route('quotaPreferred').allNotes.some((n) => /rework thread rule/.test(n)), false],
    [JSON.stringify([busy.pick.model,busy.pick.effort,busy.pick.account,busy.pick.sandbox]), JSON.stringify([idle.pick.model,idle.pick.effort,idle.pick.account,idle.pick.sandbox])], [JSON.stringify(busy.needsUserOK), JSON.stringify(idle.needsUserOK)],
    [busy.deferred, null], [note(busy, /parallel task concurrency unchanged/), true],
    [missing.why.some((n) => /bucket is depleted/.test(n)), false],
    [route('quotaExpiredSol').why.some((n) => /bucket is depleted/.test(n)), false],
    [note(idle, /queue patience.*cancellation/), true],
    [note(idle, /provider-assigned low-priority\/depleted lanes remain capacity/), true],
    // Owner 2026-12-07: a launchable company queue replaces the 8-hour reset defer.
    [route('quotaAllBusy',['implement','--exclude-account','main,b,claude']).kind, 'launch'],
    [route('quotaBoth').needsUserOK.length, 0], [route('quotaAllBusy').plan.gates.some(g=>g.kind==='personal-quota'), false],
    [route('quotaAstra', ['lookup']).pick?.launcher, 'traecli-exec'],
    [route('quotaBoth', ['lookup']).pick?.launcher, 'traecli-exec'],
    [note(route('quotaBoth', ['lookup', '--failures', '1']), /this retry is not stronger/), false],
    [route('quotaTT').pick?.account, 'ttadk'],
    [note(route('quotaAstra', ['review', '--author', 'codex']), /second TRAE reviewer/), false],
    [route('quotaAstra', ['review', '--author', 'codex']).secondOpinion?.model, undefined],
  );
  // Advice never tells the user to wait for a reset: a company candidate that can start now is launched.
  for (const cat of ['build-run', 'review', 'review-high']) {
    for (const [sc] of [['quota80'], ['quota79'], ['quotaNoLimit'], ['quotaMissing'], ['quotaChosen80'], ['quotaTT'], ['quotaNoReset']]) {
      const r = route(sc, [cat]);
      cases.push([note(r, /long builds\/large reviews:.*daily reset/), false, `${sc} ${cat}`], [r.deferred, null, `${sc} ${cat} deferred`]);
    }
  }
  cases.push([note(route('quota80'), /long builds\/large reviews:/), false],
    [note(route('quota80', ['build-run']), /quota resetTime.*TRAE normally 22:00 UTC, TTADK 16:00 UTC/), false],
    [note(route('quotaNoReset', ['build-run']), /normally 22:00 UTC/), false]);
  const bad = cases.map(([got, want, label], i) => (got === want ? null : `${i} ${label ?? ''} (${got} != ${want})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} trae daily quota    ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// ETA-based hard-lane choice (addendum, 2026-11-13 night): "depleted" alone says little, so compare expected completion
// (start delay + work minutes × slowdown) across the hard lanes and a TTADK reset. A wait is only an explicit
// scheduled dispatch; a resource-bound task never waits in a queue holding its lease/lock.
{
  const laneHome = (name, lanes) => {
    const home = fs.mkdtempSync(path.join(tmp, `lane-${name}-`));
    fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify(lanes));
    return home;
  };
  const ttOut = (resetMin) => tt({ healthy: false, reason: 'its daily token quota is used up',
    usage: { used: 100, limit: 100, utilization: 100, resetsAt: now + resetMin * 60000 } });
  const laneTr = (name, lanes, load = {}) => tr({ home: laneHome(name, lanes), load,
    models: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'deepseek-v4.1-flash'],
    modelIds: Object.fromEntries(['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol', 'deepseek-v4.1-flash'].map((m) => [m, m])),
    quota: { daily: { 'gpt-6.1-sol': { used: 100, limit: 100, remaining: 0, depleted: true, resetsAt: now + 6 * h },
      'gpt-6-astra': { used: 100, limit: 100, remaining: 0, depleted: true, resetsAt: now + 6 * h } }, weekly: null } });
  const lanes = (sol, astra) => ({ 'gpt-6.1-sol': { t: now, state: 'queued', ...sol },
    'gpt-6-astra': { t: now, state: 'queued', ...astra } });
  // Both TRAE queues are slow. Keep the faster qualified queue rather than waiting for TTADK to reset.
  S.etaDefer = { claude: cl(10, 120), codex: [acc('main', 20, 120), ttOut(40),
    laneTr('defer', lanes({ position: 500, drainPerMin: 0.5 }, { position: 600, drainPerMin: 0.5 }),
      { 'gpt-6.1-sol': { percent: 130, t: now }, 'gpt-6-astra': { percent: 130, t: now } })] };
  // Sol progresses with no queue cycles: it can start now and beats the TTADK reset.
  S.etaProgressing = { claude: cl(10, 120), codex: [acc('main', 20, 120), ttOut(540),
    laneTr('progress', lanes({ position: null, drainPerMin: null, lastProgressAt: now - 60000, itemsPerMin: 1.2 },
      { position: 600, drainPerMin: 0.2 }))] };
  // TRAE has recent progress and depleted buckets. TTADK resets first.
  S.etaResetSoon = { claude: cl(10, 120), codex: [acc('main', 20, 120), ttOut(20),
    laneTr('soon', lanes({ position: null, drainPerMin: null, lastProgressAt: now - 60000 },
      { position: 100, drainPerMin: 5 }), { 'gpt-6.1-sol': { percent: 130, t: now } })] };
  const parse = (sc, args) => parseRouteJSON(run(sc, args));
  const companyOnly = ['--exclude-account','main,b,claude'];
  const defer = parse('etaDefer', ['implement-hard',...companyOnly]);
  const progress = parse('etaProgressing', ['implement-hard', '--allow-low-priority-queue']);
  const soon = parse('etaResetSoon', ['implement-hard',...companyOnly]);
  const bound = parse('etaDefer', ['implement-hard', '--shared-lock',...companyOnly]);
  const boundQueue = parse('etaDefer', ['implement-hard', '--shared-lock', '--allow-low-priority-queue']);
  const { laneEta, patienceMinutes } = await import('../lib/eta.mjs');
  const queuedEta = (workMin, requests) => laneEta({ workMin, requests, bucketDepleted: true, position: 100, drainPerMin: 2 });
  const lightQ = queuedEta(5, 10), hardQ = queuedEta(90, 120);
  const checks = [
    ['slow qualified low-priority queue avoids reset defer', defer.deferUntil, null],
    ['shorter low-priority queue picks Sol', defer.pick?.model, 'gpt-6.1-sol'],
    ['queue uses the 20-minute evidence check', defer.queuePatienceMin, 20],
    ['progressing picks Sol', progress.pick?.model, 'gpt-6.1-sol'],
    ['progressing no defer', progress.deferred, null],
    ['progressing turn uses threshold admission', progress.why.some((s) => /TRAE .* admission:/.test(s)), true],
    ['progressing patience set', typeof progress.queuePatienceMin === 'number' && progress.queuePatienceMin > 0, true],
    ['progressing launch passes patience/alt', /--queue-patience-min \d+ --alt /.test(progress.pick?.command), true],
    ['queue exactly at 20 minutes remains eligible', soon.pick?.model, 'gpt-6-astra'],
    ['resource-bound exhausted lanes', bound.kind, 'defer'],
    ['owner-approved queue respects hard floor', ['gpt-6.1-sol', 'gpt-6-astra'].includes(boundQueue.pick?.model), true],
    ['owner-approved queue retains lock instruction', boundQueue.allNotes.some(s => /take the lease\/lock only after the first model response/.test(s)), true],
    ['ETA includes TTADK reset', defer.eta.some(r => r.account === 'ttadk'), true],
    ['ETA includes both hard TRAE alternatives', ['gpt-6.1-sol','gpt-6-astra'].every(m => defer.eta.some(r => r.account === 'trae' && r.model === m)), true],
    ['eta size: light beats a 10h reset', lightQ.completionMin < 10 * 60 + 5, true],
    ['eta size: hard loses to a 10h reset', hardQ.completionMin > 10 * 60 + 90, true],
    ['patience cap 30m', patienceMinutes({ now, ttadk: { usage: { resetsAt: now + 600 * 60000 } } }), 30],
    ['patience quarter of a 40m reset', patienceMinutes({ now, ttadk: { usage: { resetsAt: now + 40 * 60000 } } }), 10],
  ];
  // --json purity: the whole stdout is one JSON document for a code category, not a substring.
  const raw = run('etaProgressing', ['implement-hard', '--allow-low-priority-queue']);
  const trimmed = raw.trim();
  checks.push(['json purity parses whole stdout', (() => { try { return !!parseRouteJSON(trimmed).pick; } catch { return false; } })(), true]);
  checks.push(['json purity is one line', trimmed.split('\n').length, 1]);
  checks.push(['json purity braces', trimmed.startsWith('{') && trimmed.endsWith('}'), true]);
  const bad = checks.map(([label, got, want], i) => (JSON.stringify(got) === JSON.stringify(want) ? null : `${i} ${label} (${JSON.stringify(got)} != ${JSON.stringify(want)})`)).filter(Boolean);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ETA hard-lane choice ${checks.length} cases${bad.length ? ` — ${bad.join(', ')}` : ''}`);
}
// Approved nightly decision 2026-11-10-1: an idle weekly deadline can move without a card redemption.
// Exercise the real review-data CLI on quota history, with all external reads isolated from live accounts.
{
  const bin = path.join(tmp, 'quota-bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nprintf \'{"models":[]}\\n\'\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nprintf \'fixture\\n\'\n', { mode: 0o755 });
  const cards = [{ id: 'keep', expiresAt: now + 200 * h }, { id: 'spent', expiresAt: now + 200 * h }];
  const a = (name, used, resetsAt, cs = cards) => ({ name, used, resetsAt, cards: cs });
  const before = { t: now - 2 * h, claude: { used: 99, resetsAt: now - h }, codex: [
    a('idle', 0, now + 165 * h), a('natural', 100, now - h), a('redeemed', 99, now + 24 * h),
    a('expired', 80, now + 24 * h, [{ id: 'expired', expiresAt: now - h }]),
    a('unknown', 50, now + 24 * h), a('backward', 40, now + 168 * h),
    a('near-expiry', 90, now - 0.4 * h),
  ] };
  const after = { t: now - 0.5 * h, claude: { used: 0, resetsAt: now + 167 * h }, codex: [
    a('idle', 0, now + 167 * h), a('natural', 0, now + 167 * h), a('redeemed', 0, now + 167 * h, cards.slice(0, 1)),
    a('expired', 0, now + 167 * h, []),
    a('unknown', 0, now + 167 * h), a('backward', 40, now + 165 * h),
    a('near-expiry', 0, now + 167 * h, cards.slice(0, 1)),
  ] };
  const history = path.join(tmp, 'quota-history.jsonl');
  fs.writeFileSync(history, [before, after, { ...after, t: now - 0.25 * h }].map((s) => JSON.stringify(s)).join('\n') + '\n');
  const cache = path.join(tmp, 'quota-review-cache.json');
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, claude: cl(10, 120), codexAccounts: [], errors: {}, history: {} }));
  const profiles = path.join(tmp, 'quota-profiles.json'); fs.writeFileSync(profiles, '{}');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUOTA_CACHE: cache, CODEX_ACCOUNTS: profiles,
    ROUTE_LOG_FILE: path.join(tmp, 'empty-route-log'), QUOTA_LOG_FILE: history, ROUTE_LOG: '0', QUOTA_LOG: '0', TRAE_PROBE: '0' };
  const review = path.join(path.dirname(ROUTE), 'review-data.mjs');
  const q = parseRouteJSON(execFileSync(process.execPath, [...clock, review, '--hours', '24', '--json'], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })).quota;
  const reset = (who) => q.resets.find((r) => r.who === who);
  const cases = [
    [q.resets.length, 4], [reset('claude')?.kind, 'natural reset'], [reset('claude')?.unused, 1],
    [reset('codex:natural')?.kind, 'natural reset'], [reset('codex:natural')?.unused, 0],
    [reset('codex:redeemed')?.kind, 'early restart (card)'], [reset('codex:redeemed')?.usedBefore, 99],
    [reset('codex:near-expiry')?.kind, 'early restart (card)'],
    [!!reset('codex:idle'), false], [!!reset('codex:expired'), false],
    [!!reset('codex:unknown'), false], [!!reset('codex:backward'), false],
    [q.cardsExpired.length, 1], [q.cardsRedeemed.length, 2],
  ];
  const bad = cases.map(([got, want,label], i) => (got === want ? null : `${i} ${label??''} (${got})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} quota reset history ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// Sol-only quota/congestion boundaries use normal throwaway work. Light tasks require a listed light-tier model.
{
  const { BALANCE, balanceFactors, ttadkBurn } = await import('../lib/company-load.mjs');
  const SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra', min = 60000;
  const home = fs.mkdtempSync(path.join(tmp, 'balance-'));
  const usage = (used = 40, resetsAt = now + 8 * h) => ({ used, limit: 100, resetsAt });
  const bucket = (used = 38, extra = {}) => ({ ...usage(used), depleted: false, ...extra });
  const load = (percent = 35, t = now) => ({ [SOL]: { percent, t } });
  const queue = (position = 0, t = now, extra = {}) => ({ gpt: { t, position, state: position>0?'queued':'ready', lowPriority: false, ...extra } });
  const scenario = (key, trExtra = {}, ttExtra = {}) => {
    S[key] = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ search: true, usage: usage(), seenAt: now, ...ttExtra }),
      tr({ home, load: load(), quota: { daily: { [SOL]: bucket() } }, ...trExtra })] };
  };
  scenario('balanced');
  scenario('balancedBusy', { active: 10000 }, { active: 10000 });
  scenario('balancedReserve', { quota: { daily: { [SOL]: bucket(85) } } });
  scenario('balancedBelow', { quota: { daily: { [SOL]: bucket(85.1) } } });
  scenario('balancedDepleted', { quota: { daily: { [SOL]: bucket(38, { depleted: true }) } } });
  scenario('balancedNoBucket', { quota: null });
  scenario('balancedOldBucket', { quota: { daily: { [SOL]: bucket(38, { resetsAt: now - 1 }) } } });
  scenario('balancedNoLimit', { quota: { daily: { [SOL]: bucket(38, { limit: null }) } } });
  scenario('balancedHot', { load: load(150) });
  scenario('balancedCool', { load: load(120) });
  scenario('balancedNoLoad', { load: {} });
  scenario('balancedOldLoad', { load: load(90, now - 31 * min) });
  scenario('balancedExpires', { quota: { daily: { [SOL]: bucket(38, { resetsAt: now + 5 * h }) } } });
  scenario('balancedLater', { quota: { daily: { [SOL]: bucket(38, { resetsAt: now + 7 * h }) } } });
  scenario('balancedLessLeft', { quota: { daily: { [SOL]: bucket(60, { resetsAt: now + 5 * h }) } } });
  scenario('balancedDown', { healthy: false });
  scenario('balancedOut', {}, { healthy: false, quotaOut: { resetsAt: now + h } });
  const history = path.join(home, 'history.jsonl');
  const samples = [120, 90, 60].map((m, i) => ({ t: now - m * min + 1000, ttadk: { name: 'ttadk', ...usage(10 + i * 10) } }));
  fs.writeFileSync(history, samples.map((r) => JSON.stringify(r)).join('\n') + '\nnot-json\n');
  const r = (key = 'balanced', args = ['implement', '--impact', 'throwaway'], q = queue(), env = {}) => {
    fs.writeFileSync(path.join(home, 'queue-state.json'), JSON.stringify(q));
    return parseRouteJSON(run(key, args, env));
  };
  const cases = [];
  const account = (key, args, q, env) => r(key, args, q, env).pick?.account;
  for (const args of [['lookup'], ['extract'], ['draft'], ['analysis', '--stakes', 'low'], ['implement', '--impact', 'throwaway']])
    cases.push([account('balanced', args), args[0] === 'implement' ? 'trae' : 'ttadk']);
  for (const name of ['balancedDepleted', 'balancedNoBucket','balancedOldBucket', 'balancedNoLimit'])
    cases.push([account(name), 'ttadk']);
  cases.push([account('balancedHot'), 'trae']);
  cases.push([account('balancedDown'), 'ttadk']);
  for (const key of ['balancedNoLoad','balancedOldLoad']) cases.push([account(key),'trae']);
  for (const key of ['balancedBelow', 'balancedReserve', 'balancedCool', 'balancedBusy'])
    cases.push([account(key), 'trae']);
  for (const args of [['analysis'], ['implement'], ['review'], ['build-run', '--stakes', 'low'], ['browser'], ['ui-browser'], ['computer-use','--apps','com.apple.Notes'], ['image-read', '--stakes', 'low'], ['lookup', '--security'], ['lookup', '--exclude-account', 'trae']])
    cases.push([account('balanced', args), ['analysis','implement','review','build-run','image-read'].includes(args[0])?'trae':'ttadk',args.join(' ')]);
  cases.push([r('balanced', ['image-gen']).pick?.account, 'main']);
  cases.push([account('balanced', ['implement', '--impact', 'throwaway'], queue(300)), 'trae'], [account('balanced', ['implement', '--impact', 'throwaway'], queue(301)), 'trae']);
  cases.push([account('balanced', ['implement', '--impact', 'throwaway'], queue(301, now - 31 * min)), 'trae'], [account('balanced', ['implement', '--impact', 'throwaway'], {}), 'trae']);
  cases.push([account('balanced', ['implement', '--impact', 'throwaway'], queue(1, now, { high: { t: now - 10 * min, position: 3100 } })), 'trae']);
  cases.push([account('balanced', ['implement', '--impact', 'throwaway'], queue(1, now, { high: { t: now - 31 * min, position: 3100 } })), 'trae']);
  // Family isolation: other families' queues never count against GPT.
  cases.push([account('balanced', ['implement', '--impact', 'throwaway'], { ...queue(), deepseek: { t: now, position: 5000, state: 'queued' } }), 'trae']);
  cases.push([account('balancedExpires', ['analysis']), 'trae'], [account('balancedLater', ['analysis']), 'trae'],
    [account('balancedLessLeft', ['analysis']), 'trae'], [account('balancedExpires', ['analysis'], {}), 'trae']);
  const env = { QUOTA_LOG_FILE: history };
  const projected = r('balanced', ['implement'], queue(), env);
  cases.push([projected.pick?.account, 'trae'], [projected.balance?.burn?.beforeReset, true],
    [projected.why.some((s) => /TRAE gpt-6.1-sol admission:.*load 35%/.test(s)), true],
    [account('balancedNoLoad', ['implement'], queue(), env), 'trae'], [account('balanced', ['implement'], {}, env), 'trae'],
    [account('balanced', ['implement'], queue(400), env), 'trae'], [account('balancedOut', ['implement'], queue(400)), 'trae']);
  // Balancing transfers the current rung; it never substitutes an excluded/paused model or changes review count.
  scenario('balancedAstra', { quota: { daily: { [ASTRA]: bucket() } }, load: { [ASTRA]: { t: now, percent: 10 } } }, { models: [SOL, ASTRA] });
  const pausedHome = fs.mkdtempSync(path.join(tmp, 'balance-paused-'));
  const { noteFailure } = await import('../lib/trae-health.mjs');
  noteFailure(pausedHome, 'Model access temporarily restricted. (983)', now, SOL);
  scenario('balancedPaused', { home: pausedHome });
  cases.push([account('balancedPaused'), 'ttadk']);
  const idle = r(), busy = r('balancedBusy'), review = r('balanced', ['review', '--author', 'codex', '--stakes', 'low']);
  cases.push([idle.pick?.account, busy.pick?.account], [idle.pick?.effort, busy.pick?.effort], [idle.deferred, null],
    [idle.needsUserOK.length, 0], [review.pick?.model, 'sonnet'], [review.secondOpinion?.account, undefined],
    [r('balanced', ['review', '--author', 'codex']).secondOpinion?.model, review.secondOpinion?.model],
    [idle.why.some((s) => /TRAE .* admission:/.test(s)), true]);
  // Exact time/share boundaries and synthetic burn-rate failures.
  const ttAccount = { name: 'ttadk', usage: usage() };
  const factors = (q) => balanceFactors({ ttadk: ttAccount, trae: { quota: { sampledAt: now, daily: { [SOL]: q } }, load: load(), queue: queue() },
    model: SOL, category: 'analysis', stakes: 'normal', now });
  cases.push([factors(bucket(38, { resetsAt: now + BALANCE.expiresH * h })).expiresSoon, false],
    [factors(bucket(40, { resetsAt: now + h })).expiresSoon, false]);
  const burn = (rows, a = ttAccount, stamp = now) => ttadkBurn(rows, a, stamp, now);
  cases.push([burn(samples).beforeReset, true], [burn([]), null], [burn(samples, ttAccount, now - 31 * min), null],
    [burn(samples.map((s) => ({ ...s, ttadk: { ...s.ttadk, used: 40 } }))).beforeReset, false],
    [burn(samples.map((s) => ({ ...s, ttadk: { ...s.ttadk, used: 40 } }))).projectedAtReset, 40],
    [burn(samples.map((s) => ({ ...s, ttadk: { ...s.ttadk, resetsAt: now - h } }))), null],
    [burn(samples.map((s) => ({ ...s, ttadk: { ...s.ttadk, limit: 200 } }))), null],
    [burn(samples.map((s) => ({ ...s, t: now - 5 * min }))), null],
    [burn(samples.map((s) => ({ ...s, ttadk: { ...s.ttadk, used: 90 } }))), null]);
  const log = path.join(home, 'route-log.jsonl');
  r('balanced', ['implement'], queue(), { ...env, ROUTE_LOG: '1', ROUTE_LOG_FILE: log });
  const logged = parseRouteJSON(fs.readFileSync(log, 'utf8').trim());
  cases.push([logged.company, 'trae'], [logged.balance.selected, true], [logged.balance.load.percent, 35], [logged.balance?.burn?.beforeReset, true]);
  const bad = cases.map(([got, want], i) => JSON.stringify(got) === JSON.stringify(want) ? null : `${i + 1}: ${JSON.stringify(got)} != ${JSON.stringify(want)}`).filter(Boolean);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} company balancing ${cases.length} cases${bad.length ? ` — ${bad.join('; ')}` : ''}`);
}
// Explicit background work can wait on TRAE and must never consume personal quota, even on later ladder rungs.
{
  const SOL = 'gpt-6.1-sol', FLASH = 'deepseek-v4.1-flash';
  const home = fs.mkdtempSync(path.join(tmp, 'background-'));
  const depleted = { used: 100, limit: 100, remaining: 0, depleted: true, resetsAt: now + h };
  const trae = tr({ home, models: [SOL, 'gpt-6-astra', FLASH], load: { [SOL]: { percent: 99, t: now } },
    quota: { daily: { [SOL]: depleted, 'gpt-6-astra': { ...depleted, depleted: false, remaining: 50 } } } });
  fs.writeFileSync(path.join(home, 'queue-state.json'), JSON.stringify({ gpt: { t: now, position: 4000, state: 'queued', lowPriority: true } }));
  S.background = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(), trae] };
  S.backgroundOnly = { ...S.background, codex: [acc('main', 20, 120), trae] };
  S.backgroundNoModels = { ...S.background, codex: [acc('main', 20, 120), tr({ home, models: ['seed-evolving'] })] };
  S.backgroundGemini = { ...S.background, codex: [tr({ home, live: false, models: ['gemini-3.1-pro-preview'] })] };
  const r = (args, scenario = 'background', env) => parseRouteJSON(run(scenario, args, env));
  try {
    for (const args of [['lookup'], ['analysis'], ['implement'], ['docs'], ['research']]) {
      const o = r([...args, '--background']);
      assert.equal(o.pick?.account,args[0]==='research'?'trae':'ttadk'); assert.equal(o.pick?.model,args[0]==='research'?FLASH:'gpt-5.6-terra');
      assert.equal(o.pick?.launcher, 'codex-worker'); assert.equal(o.background, true);
      assert.ok(!o.why.some(n=>/TRAE lane free/.test(n)),'missing Flash load cannot displace ready TTADK');
      assert.ok(o.allNotes.some((n)=>/dependencies and build tools|launch as a background task/.test(n)));
      assert.ok(!o.allNotes.some((n) => /Above ~300, consider|hub queue position above ~300/.test(n)));
    }
    assert.equal(r(['lookup']).pick?.account, 'ttadk'); // Missing Flash load falls back to the hot account; foreground balancing is vetoed.
    assert.equal(r(['--background', 'lookup']).pick?.account, 'ttadk');
    const gemini = r(['lookup', '--background'], 'backgroundGemini');
    assert.equal(gemini.kind,'blocked');assert.equal(gemini.pick.command,null);assert.ok(!gemini.pick.company);assert.ok(gemini.plan.gates.some(g=>g.kind==='personal-quota'));
    assert.ok(gemini.allNotes.some((n) => /list --limit 1.*only if unreachable.*global-rules owner/.test(n)));
    assert.ok(!gemini.allNotes.some((n) => /twice what the task should take|codex exec still works/.test(n)));
    assert.equal(r(['implement'], 'backgroundOnly').pick?.account, 'main'); // Foreground implement requires the normal tier.
    assert.equal(r(['implement', '--background'], 'backgroundOnly').pick?.model, FLASH);
    assert.equal(r(['lookup','--background','--security']).pick?.model,'gpt-5.6-terra');
    assert.equal(r(['lookup','--background','--security']).pick?.account,'ttadk');
    for (const args of [['review', '--security'], ['review-high', '--security']]) {
      const o = r([...args, '--background'], 'backgroundOnly');
      // Adversarial reviews use the company non-GPT model in the background lane too; no second family here.
      assert.equal(o.kind,'launch');assert.equal(o.pick.account,'trae');assert.ok(o.plan.gates.some(g=>g.phase==='acceptance'));assert.ok(o.secondOpinion);assert.equal(o.secondOpinion.command,null);
    }
    {
      const o = r(['lookup', '--exclude-model', 'gpt,deepseek', '--background'], 'backgroundOnly');
      assert.equal(o.kind,'blocked');assert.equal(o.pick.command,null);assert.ok(o.plan.gates.some(g=>g.kind==='personal-quota'));assert.equal(o.secondOpinion,null);
      assert.ok(o.tellUser.some((n) => /No runnable authorized background lane|personal quota/.test(n)));if(o.kind==='defer') assert.ok(o.needsUserOK.some(n=>/personal quota now, or wait/.test(n)));
    }
    assert.equal(r(['image-read', '--background']).pick?.account, 'ttadk');
    for (const args of [['browser'], ['ui-browser'], ['computer-use'], ['build-run'], ['image-read', '--device-lease'], ['lookup', '--device-lease'], ['lookup', '--shared-lock']]) {
      const o = r([...args, '--background']);
      if(args.includes('--device-lease')||args[0]==='computer-use') {assert.equal(o.blocked,true);continue;}
      assert.equal(o.pick?.account, 'ttadk'); assert.ok(!o.why.some((n) => n.startsWith('background:')));
    }
    assert.equal(r(['lookup', '--background', '--exclude-account', 'trae']).pick?.account, 'ttadk');
    assert.equal(r(['lookup', '--background', '--exclude-model', SOL]).pick?.model,'gpt-5.6-terra');
    for (const scenario of ['backgroundNoModels', 'ttOutTraeDown', 'fresh', 'unreadable']) {
      const o = r(['lookup', '--background', '--urgent'], scenario);
      if(scenario==='fresh') {assert.equal(o.kind,'launch');assert.equal(o.pick.account,'main');continue;}
      assert.ok(!o.pick||o.pick.command===null); assert.equal(o.secondOpinion, null); assert.equal(o.redeemFirst, null);
      assert.ok(o.tellUser.some((n) => /No runnable authorized background lane|personal quota/.test(n)));
      if(o.kind==='defer') assert.equal(o.needsUserOK.some(n=>/personal quota now, or wait/.test(n)), S[scenario].codex.some(a=>['ttadk','trae'].includes(a.kind)));
    }
    for (const args of [['implement', '--failures', '20'], ['design'], ['review-high'], ['review', '--author', 'codex'], ['second-opinion', '--against', 'codex']]) {
      const o = r([...args, '--background']);
      for (const p of [o.pick,o.secondOpinion].filter(Boolean)) {if(p.company) {assert.equal(p.vendor,'codex');assert.ok(['trae','ttadk'].includes(p.account));} else {assert.equal(p.command,null);assert.ok(o.needsUserOK.some(n=>/personal quota/.test(n)));}}
    }
    const log = path.join(home, 'routes.jsonl');
    r(['lookup', '--background', '--project', 'p', '--name', 'nightly'], 'background', { ROUTE_LOG: '1', ROUTE_LOG_FILE: log });
    const logged = parseRouteJSON(fs.readFileSync(log, 'utf8'));
    assert.equal(logged.background, true); assert.equal(logged.pick?.account, 'ttadk');
    console.log('ok   background lane: depletion, congestion, security, exclusions, launch, log and company-only escalation');
  } catch (e) { fail++; console.log(`FAIL background lane: ${e.stack}`); }
}
// Background uses the light tier unless hard rules apply; image-reading keeps its vision-specific order.
{
  const SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra', FLASH = 'deepseek-v4.1-flash', PRO = 'deepseek-v4-pro', SEED = 'seed-evolving';
  const home = fs.mkdtempSync(path.join(tmp, 'background-order-'));
  const ids = [SOL, ASTRA, FLASH, PRO, SEED];
  const bucket = (depleted = false) => ({ used: depleted ? 100 : 20, limit: 100, remaining: depleted ? 0 : 80, depleted, resetsAt: now + h });
  const active = { [SOL]: bucket(), [ASTRA]: bucket() };
  const expired = (depleted = false) => ({ ...bucket(depleted), resetsAt: now - 1 });
  const scenario = (daily, models = ids, extra = {}) => {
    S.backgroundOrder = { claude: cl(10, 120), codex: [acc('main', 20, 120), tr({ home, models,
      modelIds: Object.fromEntries(models.map((id) => [id, id])), quota: daily === null ? null : { daily }, ...extra })] };
  };
  const r = (args = ['analysis']) => parseRouteJSON(run('backgroundOrder', [...args, '--background']));
  const cases = [
    [{ ...active, [SOL]: bucket(true) }, ['analysis'], FLASH, 2],
    [{ ...active, [ASTRA]: bucket(true) }, ['analysis'], FLASH, 2],
    [{ [SOL]: bucket(true), [ASTRA]: bucket(true) }, ['lookup'], FLASH, 2],
    [{ [ASTRA]: bucket(true) }, ['analysis', '--stakes', 'high'], ASTRA, 1, [ASTRA]],
    [{ ...active, [ASTRA]: bucket(true) }, ['analysis', '--exclude-model', ASTRA], FLASH, 2],
    [{ [SOL]: bucket(true), [ASTRA]: bucket(true) }, ['analysis', '--exclude-model', SOL], FLASH, 2],
    [active, ['analysis'], FLASH, 2],
    [active, ['analysis', '--exclude-model', FLASH], SOL, 3],
    // Light background work starts on the light list even when its bucket is known/bucketed or quota is unknown; it
    // does not detour to Sol first (the difficulty policy makes ordinary background analysis a light row).
    [{ ...active, [FLASH]: bucket() }, ['analysis'], FLASH, 3],
    [{ ...active, [FLASH]: { used: null, limit: null, remaining: null, depleted: false, resetsAt: null }, [PRO]: bucket() }, ['analysis'], FLASH, 3],
    [{ ...active, [FLASH]: bucket(), [PRO]: bucket() }, ['analysis'], FLASH, 3],
    [active, ['analysis', '--exclude-model', 'deepseek'], SOL, 3],
    [active, ['review-high'], SOL, 3],
    [active, ['review', '--impact', 'release'], SOL, 3],
    [active, ['second-opinion', '--against', 'claude', '--stakes', 'high'], ASTRA, 3],
    [null, ['analysis'], FLASH, 3],
    [{}, ['analysis'], FLASH, 3],
    [undefined, ['analysis'], FLASH, 3],
    [{ [SOL]: bucket(true), [ASTRA]: bucket(true) }, ['analysis', '--security'], FLASH, 2],
    [{ ...active, [FLASH]: bucket(), [PRO]: bucket() }, ['analysis', '--security'], FLASH, 3],
    [null, ['analysis', '--security'], FLASH, 3],
    [{ ...active, [SOL]: bucket(true) }, ['image-read'], SOL, 1],
    [{ ...active, [ASTRA]: bucket(true) }, ['image-read'], SOL, 3],
    [active, ['image-read'], SOL, 3],
    [{ ...active, [SOL]: bucket(true) }, ['image-read', '--security'], SEED, 2],
    [{ ...active, [SEED]: bucket() }, ['image-read'], SOL, 3],
    [{ ...active, [SEED]: bucket() }, ['image-read', '--security'], SEED, 3],
    [null, ['image-read'], SOL, 3],
    [null, ['image-read', '--security'], SEED, 3],
    [active, ['image-read', '--exclude-model', SEED], SOL, 3],
    [{ ...active, [SOL]: expired(true) }, ['analysis'], FLASH, 2],
    [{ [SOL]: expired(true), [ASTRA]: expired(true) }, ['analysis'], FLASH, 3],
    [{ ...active, [FLASH]: expired(), [PRO]: bucket() }, ['analysis'], FLASH, 3],
  ];
  try {
    for (const [daily, args, model, step, models = ids] of cases) {
      fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify(step === 1 || model === FLASH
        ? { [model]: { t: now, position: 0, state: 'ready' } } : {}));
      scenario(daily, models, args[0]==='image-read'?{load:{[SOL]:{percent:35,t:now}}}:{});
      let o = r(args);
      assert.equal(o.kind, 'launch', `${model} step ${step}: ${JSON.stringify(args)}`);
      if(['review-high'].includes(args[0])||args.includes('release')) {assert.ok(o.pick);assert.equal(o.kind,'launch');assert.ok(o.plan.gates.some(g=>g.phase==='acceptance'),JSON.stringify({args,category:o.category,cls:o.plan.task.reviewClass,impact:o.plan.task.impact,gates:o.plan.gates}));continue;}
      assert.equal(o.pick?.model, model, `${args.join(' ')} step ${step}`);
      assert.equal(o.pick?.account, 'trae'); assert.equal(o.pick?.launcher, 'codex-worker');
      assert.ok(o.why.some((n) => n.startsWith('background:') && n.includes(`(step ${step})`)), JSON.stringify(o.why));
      if (step === 3&&o.plan.primary.estimate.noPrioritySpend!==true) assert.ok(o.why.some((n) => /normal TRAE pick.*spend[s]? high-priority quota/.test(n)));
      if (args[0] === 'image-read') assert.ok([SOL, ASTRA, SEED].includes(o.pick?.model));
      if (args.includes('--security')) assert.ok(!o.pick?.model.startsWith('gpt-'));
      assert.ok(!o.needsUserOK.some((n) => /personal quota/.test(n)));
    }
    scenario(active);
    // Security reviews are adversarial: the company non-GPT model runs even in the background lane.
    for (const args of [['review-high', '--security'], ['review', '--security']]) {
      const o = r(args);assert.equal(o.kind,'launch');assert.equal(o.pick.account,'trae');assert.ok(o.plan.gates.some(g=>g.phase==='acceptance'));
    }
    for (const args of [['image-read', '--security', '--exclude-model', SEED], ['analysis', '--security', '--exclude-model', FLASH]]) {
      const o=r(args);assert.equal(o.kind,'blocked');assert.equal(o.pick.command,null);assert.ok(o.plan.gates.some(g=>g.kind==='personal-quota'));assert.ok(o.tellUser.some((n)=>/No runnable authorized background lane|personal quota/.test(n)));
    }
    // Unknown quota retains the ordinary rung; an Astra rung keeps its tier even if Sol is depleted.
    const args = ['implement', '--failures', '5'];
    scenario(null);assert.ok(r(args).pick);assert.ok(!r(args).plan.reasons?.some(p=>p.code==='PREVIOUS_ATTEMPT_UNKNOWN'));
    fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify({ [SOL]: { t: now, position: 0, state: 'ready' } }));
    scenario({ ...active, [SOL]: bucket(true) });{
      const depletedSol = r(args);
      assert.equal(depletedSol.kind, 'launch');assert.ok(depletedSol.pick?.company);assert.ok(!depletedSol.plan.gates.some(g=>g.kind==='personal-quota'));assert.ok(!depletedSol.plan.reasons?.some(p=>p.code==='PREVIOUS_ATTEMPT_UNKNOWN'));
    }
    fs.rmSync(path.join(home, 'lane-state.json'));
    // Fallback service code still requires review; sensitive acceptance keeps the stronger family.
    scenario(active);
    assert.ok(r(['implement']).allNotes.some((n) => /no review/.test(n)));
    const reviewed = r(['review', '--author', 'codex', '--impact', 'release']);
    assert.ok(!reviewed.pick?.model.startsWith('deepseek'));
    assert.ok(!reviewed.secondOpinion?.model.startsWith('deepseek'));
    // Model pauses and explicit exclusions apply before quota preference.
    const pausedHome = fs.mkdtempSync(path.join(tmp, 'background-order-paused-'));
    const { noteFailure } = await import('../lib/trae-health.mjs');
    noteFailure(pausedHome, '-32600: model `gpt-6.1-sol` is unavailable because its metadata could not be resolved', now, SOL);
    scenario({ [SOL]: bucket(true), [ASTRA]: bucket(true) }, ids, { home: pausedHome });
    assert.equal(r().pick?.model, FLASH);
    console.log(`ok   background model order: ${cases.length} quota/security/vision cases, tiers, quality gates and pauses`);
  } catch (e) { fail++; console.log(`FAIL background model order: ${e.stack}`); }
}
// 2026-11-13 GPT benchmark: bucket-free GPTs precede depleted lanes and DeepSeek, on TRAE only.
{
  const SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra', SOL56 = 'gpt-5.6-sol', GPT55 = 'gpt-5.5', TERRA56 = 'gpt-5.6-terra';
  const FLASH = 'deepseek-v4.1-flash', PRO = 'deepseek-v4-pro', SEED = 'seed-evolving';
  const ids = [SOL, ASTRA, SOL56, GPT55, TERRA56, FLASH, PRO, SEED, 'gpt-5.6-luna', 'gpt-5.4'];
  const home = fs.mkdtempSync(path.join(tmp, 'bucket-free-gpt-'));
  const bucket = (depleted = false) => ({ used: depleted ? 80 : 20, limit: 80, remaining: depleted ? 0 : 60, depleted, resetsAt: now + h });
  const active = { [SOL]: bucket(), [ASTRA]: bucket(), [SOL56]: bucket() };
  const r = (args, { daily = active, models = ids, company = true, queue = 0, extra = {}, env = {} } = {}) => {
    const trae = tr({ home, models, modelIds: Object.fromEntries(ids.map((id) => [id, id.toUpperCase()])),
      quota: daily === null ? null : { daily },load:Object.fromEntries(ids.map(id=>[id,{percent:35,t:now}])), ...extra });
    fs.writeFileSync(path.join(trae.home, 'queue-state.json'), JSON.stringify({
      gpt: { t: now, position: queue, state: queue>0?'queued':'ready' }, deepseek: { t: now, position: queue, state: queue>0?'queued':'ready' },
    }));
    S.bucketFreeGPT = { claude: cl(10, 120), codex: [acc('main', 20, 120), ...(company ? [tt({ models: [SOL] })] : []), trae] };
    return parseRouteJSON(run('bucketFreeGPT', args, env));
  };
  try {
    for (const cat of ['lookup', 'extract', 'draft']) {
      const balanced = r([cat]), direct = r([cat], { company: false });
      for (const o of [balanced, direct]) {
        assert.equal(o.pick?.model, TERRA56); assert.equal(o.pick?.account, 'trae');
        assert.equal(o.pick?.effort, 'medium'); assert.equal(o.pick?.launcher, 'traecli-exec');
        assert.ok(o.pick?.command.includes('-m GPT-5.6-TERRA'));
        assert.ok(o.why.some((n) => /no daily bucket.*no high-priority quota spent.*no low-priority lane/.test(n)));
        assert.deepEqual(o.needsUserOK, []);
      }
      assert.equal(balanced.balance.bucketFree, true); assert.equal(balanced.balance.remainingShare, null);
      assert.equal(r([cat], { daily: { ...active, [SOL]: bucket(true) } }).pick?.model, TERRA56);
      assert.equal(r([cat], { queue: 301 }).pick?.account, 'trae');
      assert.equal(r([cat, '--exclude-account', 'trae']).pick?.account, 'ttadk');
      assert.equal(r([cat, '--security']).pick?.model, FLASH); // Security blocks GPT, not safe fallback balancing.
      assert.equal(r([cat, '--exclude-model', TERRA56]).pick?.model, GPT55);
      assert.equal(r([cat], { daily: { ...active, [TERRA56]: bucket() } }).pick?.model, TERRA56); // First light-tier candidate passes reserve.
    }
    for (const args of [['analysis'], ['implement'], ['docs'], ['research']]) {
      const o = r([...args, '--background'], { queue: 4000, extra: { load: { [GPT55]: { t: now, percent: 99 } } } });
      assert.equal(o.pick?.account,'trae'); assert.equal(o.pick?.model,TERRA56); assert.equal(o.pick?.launcher, 'codex-worker');
      assert.ok(o.pick?.command.includes('--model GPT-5.6-TERRA'));
      assert.ok(o.why.some(n=>/TRAE .* admission:/.test(n)),'unknown model load uses the low-priority threshold');
      assert.ok(!o.needsUserOK.some((n) => /personal quota/.test(n)));
    }
    assert.equal(r(['design','--background']).pick.model,ASTRA); assert.equal(r(['review-high','--background']).pick.account,'trae');
    assert.equal(r(['analysis', '--background'], { daily: { ...active, [SOL]: bucket(true), [ASTRA]: bucket(true) } }).pick?.model, TERRA56);
    const cheap = r(['analysis', '--background', '--exclude-model', TERRA56]);
    assert.equal(cheap.pick?.model, GPT55); assert.ok(cheap.pick?.command.includes('--model GPT-5.5'));
    assert.equal(r(['analysis', '--background', '--exclude-model', `${GPT55},${TERRA56}`]).pick?.model, FLASH);
    assert.equal(r(['analysis', '--background'], { daily: { ...active, [GPT55]: bucket(), [TERRA56]: bucket() } }).pick?.model, TERRA56);
    assert.equal(r(['analysis', '--background'], { daily: { ...active, [GPT55]: { ...bucket(), resetsAt: now - 1 } } }).pick?.model, TERRA56);
    assert.equal(r(['analysis', '--background'], { models: [GPT55], company: false }).pick?.model, GPT55);
    assert.equal(r(['lookup'], { models: [GPT55], company: false }).pick?.account, 'trae');
    assert.equal(r(['analysis', '--background', '--security']).pick?.model, FLASH);
    assert.equal(r(['analysis', '--background', '--exclude-model', 'gpt']).pick?.model, FLASH);
    for (const args of [['review', '--security'], ['review-high', '--security']]) {
      const o = r([...args, '--background'], { company: false });
      // Adversarial reviews stay on the company non-GPT model; the missing second family is surfaced as a question.
      assert.equal(o.kind,'launch');assert.equal(o.pick.account,'trae');assert.ok(o.plan.gates.some(g=>g.phase==='acceptance'));
    }
    for (const daily of [null, {}, { [SOL]: null }, { [SOL]: { ...bucket(), resetsAt: now - 1 } }]) {
      // The unknown TRAE start does not displace a ready company lane.
      assert.equal(r(['analysis','--background'],{daily}).pick?.account,'ttadk','unknown priority uses the low-priority rule');
      assert.equal(r(['lookup'], { daily }).pick?.account, 'ttadk');
      assert.equal(r(['lookup'], { daily, company: false }).pick?.model, TERRA56);
    }
    // Non-cheap foreground work and vision/capability routes are unchanged.
    assert.equal(r(['analysis', '--stakes', 'low']).pick?.model, TERRA56);
    assert.equal(r(['analysis'], { company: false }).pick?.model, SOL);
    assert.equal(r(['image-read', '--background']).pick?.model, SOL);
    assert.equal(r(['image-read', '--background'], { daily: { ...active, [SOL]: bucket(true) } }).pick?.model, SOL);
    assert.equal(r(['image-read'],{company:false,daily:{...active,[SOL]:bucket(true)}}).pick?.model,ASTRA); // No measured start for depleted Sol.
    for (const args of [['build-run', '--background'], ['browser', '--background'], ['lookup', '--shared-lock'], ['lookup', '--background', '--device-lease']])
      if(args.includes('--device-lease')) assert.equal(r(args).blocked,true); else assert.equal(r(args).pick?.account,args[0]==='build-run'||args.includes('--shared-lock')?'trae':'ttadk',args.join(' '));
    // Astra escalation and the review count/account survive the new preferences. A light row first walks its light
    // list (Terra, 5.5, DeepSeek), then Sol's effort notches, and only then Astra — never sideways to a light model.
    assert.ok(r(['implement','--background','--failures','4'],{company:false}).pick?.company);
    assert.ok(r(['implement','--background','--failures','5'],{company:false}).pick?.company);
    const baselineReview = r(['review', '--author', 'codex'], { models: ids.filter((id) => ![GPT55, TERRA56].includes(id)) });
    const review = r(['review', '--author', 'codex']);
    const tuple=p=>p?[p.vendor,p.model,p.effort,p.account,p.sandbox]:null;
    assert.deepEqual(tuple(review.pick),tuple(baselineReview.pick)); assert.deepEqual(tuple(review.secondOpinion),tuple(baselineReview.secondOpinion));
    const pausedHome = fs.mkdtempSync(path.join(tmp, 'bucket-free-paused-'));
    const { noteFailure } = await import('../lib/trae-health.mjs');
    noteFailure(pausedHome, '-32600: model `gpt-5.6-terra` is unavailable because its metadata could not be resolved', now, TERRA56);
    assert.equal(r(['analysis', '--background'], { extra: { home: pausedHome } }).pick?.model, GPT55);
    assert.equal(r(['lookup'], { extra: { home: pausedHome } }).pick?.model, GPT55);
    noteFailure(pausedHome, 'Model access temporarily restricted. (983)', now, SOL);
    assert.equal(r(['analysis', '--background'], { extra: { home: pausedHome } }).pick?.model, FLASH);
    assert.equal(r(['lookup'], { extra: { home: pausedHome } }).pick?.model, FLASH);
    const log = path.join(home, 'routes.jsonl');
    r(['lookup', '--project', 'p', '--name', 'free-gpt'], { env: { ROUTE_LOG: '1', ROUTE_LOG_FILE: log } });
    const logged = parseRouteJSON(fs.readFileSync(log, 'utf8').trim());
    assert.equal(logged.company, 'trae'); assert.equal(logged.pick?.model, TERRA56); assert.equal(logged.balance.bucketFree, true);
    console.log('ok   bucket-free TRAE GPT: cheap/background preference, quota, mapping, security, vision, balancing, tiers and pauses');
  } catch (e) { fail++; console.log(`FAIL bucket-free TRAE GPT: ${e.stack}`); }
}
// Fix-round regressions: approval follows actual accounts, and company GPT floors/telemetry survive Sol loss.
{
  const SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra', SOL56 = 'gpt-5.6-sol', GPT55 = 'gpt-5.5', TERRA56 = 'gpt-5.6-terra';
  const home = fs.mkdtempSync(path.join(tmp, 'actual-personal-quota-'));
  const bucket = (depleted = false) => ({ used: depleted ? 80 : 20, limit: 80, remaining: depleted ? 0 : 60, depleted, resetsAt: now + 72 * h });
  const active = { [SOL]: bucket(), [ASTRA]: bucket(), [SOL56]: bucket() };
  const r = (args, { models = [GPT55], daily = active, sampledAt = now, company = false } = {}) => {
    S.actualPersonalQuota = { claude: cl(10, 120), codex: [acc('main', 20, 120), ...(company ? [tt()] : []),
      tr({ home, models, quota: { daily, sampledAt } })] };
    return parseRouteJSON(run('actualPersonalQuota', args));
  };
  const gated = (o) => o.needsUserOK.some((n) => n.startsWith('personal quota:'));
  try {
    // V10/V11: every retry is tied to a real preceding tuple; count-only retries are blocked.
    const next = r(['lookup','--failures','1','--actual',`codex:${GPT55}:medium@trae`]);
    assert.equal(next.pick.model,SOL); assert.equal(next.pick.effort,'medium'); assert.ok(gated(next)); // Retry promotes the light task to normal; GPT-5.5 is below that tier.
    for(const model of [GPT55,TERRA56,SOL,ASTRA,SOL56]) {
      const missing=r(['lookup','--failures','3'],{models:[model]});
      assert.ok(missing.pick);assert.ok(!missing.plan.reasons?.some(r=>r.code==='PREVIOUS_ATTEMPT_UNKNOWN'));assert.ok(missing.why.some(w=>/assumed first/.test(w)));
    }
    for(const urgent of [[],['--urgent']]) {
      const proposal=r(['science','--failures','2','--actual',`codex:${SOL}:max@trae`,...urgent],{models:[SOL]});
      assert.equal(proposal.pick.model,ASTRA); assert.equal(proposal.pick.account,'main'); assert.ok(gated(proposal));
      assert.equal(proposal.pick.command,null);
    }
    for(const flags of [['--exclude-model','gpt'],['--exclude-account','trae'],['--security']])
      assert.ok(gated(r(['lookup',...flags])));
    const depleted=Object.fromEntries([SOL,ASTRA,SOL56,GPT55,TERRA56].map(id=>[id,bucket(true)]));
    const allGPTs=[SOL,ASTRA,SOL56,GPT55,TERRA56];
    const unmeasured = r(['lookup'],{models:[SOL],daily:depleted});
    assert.equal(unmeasured.kind, 'launch');
    assert.equal(unmeasured.pick.account, 'trae');
    assert.deepEqual(unmeasured.needsUserOK, []);
    for(const args of [['image-gen'],['claude-tools'],['second-opinion','--against','codex'],['review-high','--author','codex']])
      assert.equal(gated(r(args,{models:[SOL]})),!['image-gen','claude-tools','review-high'].includes(args[0]),`personal consent/standing exception: ${args[0]}`);
    assert.equal(r(['computer-use']).blocked,true);
    const design=r(['design'],{models:[SOL]});
    assert.equal(design.pick.account,'trae'); assert.equal(design.secondOpinion,null); assert.ok(!gated(design));
    for(const urgent of [[],['--urgent']]) {
      const fallback=r(['design',...urgent],{models:['deepseek-v4.1-flash']});
      assert.equal(fallback.pick.vendor,'codex'); assert.equal(fallback.pick.account,'main'); assert.ok(gated(fallback));
    }
    for(const options of [{},{models:[SOL],daily:depleted},{models:allGPTs,daily:depleted}]) {
      const blocked=r(['lookup','--background','--failures','20','--urgent'],options);
      assert.ok(!blocked.plan.reasons?.some(p=>p.code==='PREVIOUS_ATTEMPT_UNKNOWN'));
      if (blocked.kind === 'defer') {
        assert.equal(options.daily, depleted);
        assert.equal(blocked.plan.trigger, 'capacity-reset');
        assert.ok(blocked.deferUntil > now);
      } else if (blocked.kind === 'launch') {
        assert.ok(blocked.pick.company);
        assert.ok(!gated(blocked));
      } else {
        assert.ok(blocked.blocked);
        assert.ok(blocked.plan.gates.length > 0, 'background capacity needs a decision');
      }
    }
    // Losing Sol must not lower the floor for judgment rows, alternate-Sol tiers, high stakes or authorship.
    for (const args of [['analysis'], ['docs'], ['research'], ['design'], ['review', '--author', 'codex'],
      ['analysis', '--stakes', 'high'], ['lookup', '--stakes', 'high'], ['implement-hard', '--impact', 'throwaway']]) {
      const hard = ['design', 'implement-hard'].includes(args[0]) || args.includes('high');
      const candidate = hard ? ASTRA : GPT55;
      const withSol = r([...args, '--background'], { models: [SOL, candidate] });
      const withoutSol = r([...args, '--background'], { models: [candidate] });
      if(args.includes('--author')) {assert.equal(withoutSol.kind,'blocked');assert.equal(withoutSol.pick.command,null);assert.ok(gated(withoutSol));continue;}
      assert.equal(withoutSol.pick?.model, candidate); assert.equal(withoutSol.pick?.effort, withSol.pick?.effort, args.join(' '));
      if (hard) {const fallback=r([...args,'--background']);assert.equal(fallback.kind,'blocked');assert.ok(!fallback.pick?.company,'hard work cannot use GPT-5.5');assert.ok(gated(fallback),'personal hard option remains gated');}
    }
    // A future reset cannot make an old or missing reading current; state-cache checkedAt is not the quota sample.
    // With no current bucket reading, a light row starts on the light list (no evidence to prefer Sol's bucket).
    const models = [SOL, ASTRA, SOL56, GPT55, TERRA56];
    for (const sampledAt of [null, now - 31 * 60000, now - 48 * h, now + h]) {
      assert.equal(r(['analysis', '--background'], { models, sampledAt }).pick?.model, TERRA56);
      assert.equal(r(['lookup'], { models, sampledAt }).pick?.model, TERRA56);
      assert.equal(r(['lookup'], { models, sampledAt, company: true }).pick?.account, 'ttadk');
      assert.equal(r(['analysis'], { models, sampledAt, daily: { ...active, [SOL]: bucket(true) } }).pick?.model, SOL);
    }
    assert.equal(r(['analysis', '--background'], { models, sampledAt: now - 29 * 60000 }).pick?.model, TERRA56);
    const deterministic=r(['analysis'],{models,sampledAt:now-29*60000,daily:{...active,[SOL]:bucket(true)}});
    // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”.
    assert.equal(deterministic.pick.model,SOL56); assert.ok(deterministic.why.length>0);
    console.log('ok   actual personal approval, one-model/excluded/depleted neighbours, background isolation, company effort floors and quota reading age');
  } catch (e) { fail++; console.log(`FAIL fix-round routing regressions: ${e.stack}`); }
}
finish(fail);
