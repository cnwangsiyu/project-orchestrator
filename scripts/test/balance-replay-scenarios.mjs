#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { fixtureExclusions } from './helpers/route-fixture.mjs';
// Replay sanitized route evidence and exercise real route decisions with fixed clocks and fixture accounts.
// No provider calls, login files, live profiles or worker launches.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { balanceFactors, modelLoad, ttadkBurn } from '../lib/company-load.mjs';
import { noteFailure } from '../lib/trae-health.mjs';
import { reviewArgs } from './helpers/review-intent.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const evidence = JSON.parse(fs.readFileSync(new URL('./fixtures/balance-evidence.json', import.meta.url), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-replay-'));
const home = path.join(tmp, 'trae'); fs.mkdirSync(home);
const clock = path.join(tmp, 'clock.mjs');
fs.writeFileSync(clock, 'Date.now = () => Number(process.env.BALANCE_FIXTURE_TIME);\n');
const profiles = path.join(tmp, 'profiles.json'); fs.writeFileSync(profiles, '{}');
const SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra', SOL56 = 'gpt-5.6-sol';
const TERRA = 'gpt-5.6-terra', GPT55 = 'gpt-5.5', FLASH = 'deepseek-v4.1-flash';
const ids = [SOL, ASTRA, SOL56, TERRA, GPT55, FLASH];
const min = 60000, h = 60 * min, now = Date.parse('2026-11-13T21:00:00Z');
const bucket = (share, t = now, reset = t + 8 * h) => ({ used: 100 * (1 - share), limit: 100,
  remaining: 100 * share, depleted: share === 0, resetsAt: reset });
const load = (percent, t = now) => ({ percent, t });
let routeCalls = 0;
const routeTimings = [];
const run = (args, { t = now, daily = { [SOL]: bucket(0), [ASTRA]: bucket(.6), [SOL56]: bucket(.94) },
  models = ids, loads = { [SOL]: load(35, t) }, queue = {}, sampledAt = t, projected = true,
  ttShare = .33, burn = null, traeHealthy = true, traeHome = home, company = true, logged = false } = {}) => {
  const a = args.slice();
  if (['implement', 'implement-hard', 'debug', 'science'].includes(a[0]) && !a.includes('--impact')) a.push('--impact', 'service');
  const reset = burn?.resetsAt ?? t + 18 * h;
  const stamp = burn?.sampledAt ?? t, span = burn?.spanMin ?? 60;
  const rate = burn?.perHour ?? (projected ? 50e6 : 1e6), limit = 500e6, used = limit * (1 - ttShare);
  const usage = { used, limit, resetsAt: reset };
  const history = path.join(tmp, 'history.jsonl');
  fs.writeFileSync(history, JSON.stringify({ t: stamp - span * min,
    ttadk: { name: 'ttadk', ...usage, used: used - rate * span / 60 } }) + '\n');
  const tt = { name: 'ttadk', kind: 'ttadk', home: path.join(tmp, 'ttadk'), healthy: true, live: true,
    browser: true, desktop:true, search: true, searchLive: true, models: [SOL], windows: [], seenAt: stamp, usage };
  const trae = { name: 'trae', kind: 'trae', home: traeHome, healthy: traeHealthy, live: true, search: true,
    models, modelIds: Object.fromEntries(models.map((id) => [id, id.toUpperCase()])), windows: [],
    load: loads, quota: daily === null ? null : { sampledAt, daily } };
  fs.writeFileSync(path.join(traeHome, 'queue-state.json'), JSON.stringify(queue));
  fs.writeFileSync(path.join(traeHome, 'lane-state.json'), JSON.stringify(queue.lanes ?? {}));
  const cache = path.join(tmp, 'cache.json');
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: t, claude: null, codexAccounts: [...(company ? [tt] : []), trae], errors: {}, history: {} }));
  const routeLog = path.join(tmp, 'routes.jsonl');
  const call = ++routeCalls, started = performance.now();
  let output;
  try {
    output = execFileSync(process.execPath, ['--import', clock, path.join(root, 'route.mjs'), ...fixtureExclusions(a,path.join(tmp,'rules'),t), '--json', '--mode', 'default'], {
      encoding: 'utf8', timeout: 5000, env: { ...process.env, BALANCE_FIXTURE_TIME: String(t), ROUTE_NOW:String(t), CODEX_ACCOUNTS: profiles,
        QUOTA_CACHE: cache, QUOTA_LOG: '0', QUOTA_LOG_FILE: history, ROUTE_LOG: logged ? '1' : '0', ROUTE_LOG_FILE: routeLog,
        HOME: tmp, ROUTE_SNAPSHOT_FILE: '', TRAE_PROBE: '0', RULES_SHARED: path.join(tmp, 'rules') },
    });
  } catch (error) {
    console.error(`\nBALANCE_REPLAY_ROUTE_FAILURE call=${call}; args=${a.join(' ')}; elapsedMs=${Math.round(performance.now() - started)}; code=${error.code ?? 'none'}; signal=${error.signal ?? 'none'}\n`);
    throw error;
  }
  routeTimings.push(performance.now() - started);
  const result = JSON.parse(output);
  if (logged) result.logged = JSON.parse(fs.readFileSync(routeLog, 'utf8').trim().split('\n').at(-1));
  return result;
};

try {
  const day = { [SOL]: bucket(.8) };
  const options = { models: [SOL], daily: day };
  const traeEta = r => r.eta.find(e => e.account === 'trae' && e.model === SOL);
  const queue = (position, drainPerMin, t = now) => ({
    lanes: { [SOL]: { position, drainPerMin, t, state: 'queued' } },
  });

  // Unknown or stale low-priority start cannot confirm capacity. A measured
  // queue has an exact 20-minute limit.
  for (const sample of [{}, queue(9999, 1, now - 31 * min), queue(421, null)]) {
    const r = run(['implement'], { ...options, daily: { [SOL]: bucket(0) }, loads: {}, queue: sample });
    assert.deepEqual([r.pick.account, r.pick.model], ['ttadk', SOL]);
    assert.equal(traeEta(r).startDelayMin, null);
    assert.equal(traeEta(r).confidence, 'UNKNOWN');
    assert.match(r.shortWhy.join('\n'), /start wait unknown/);
  }
  for (const minutes of [1, 20, 21]) {
    const r = run(['implement'], { ...options, queue: queue(minutes, 1), logged: true });
    assert.deepEqual([r.pick.account, r.pick.model], [minutes > 20 ? 'ttadk' : 'trae', SOL]);
    assert.equal(traeEta(r).startDelayMin, minutes);
    assert.equal(r.balance.candidates[0].admission.queueExceeded, minutes > 20);
    assert.deepEqual(r.logged.balance.candidates, r.balance.candidates);
  }

  // Direct load is model-specific. Only low or unknown priority uses the load threshold.
  const family = modelLoad({ [SOL]: load(24), [SOL56]: load(45), [FLASH]: load(59) }, ASTRA, now);
  assert.equal(family.percent, 45); assert.equal(family.source, 'family');
  assert.equal(modelLoad({ [FLASH]: load(29) }, ASTRA, now).source, 'account');
  assert.equal(modelLoad({ [SOL]: load(90, now - 31 * min) }, ASTRA, now), null);
  assert.equal(modelLoad({ [SOL]: load(90, now + 1) }, ASTRA, now), null);
  assert.equal(modelLoad({ [SOL]: load(90), [ASTRA]: load(24) }, ASTRA, now).percent, 24);
  const hard = run(['implement-hard']);
  assert.equal(hard.pick.model, ASTRA);
  assert.equal(hard.balance.astraUnitsEvidence.used, 40, 'Astra uses its own units rather than sibling load');
  for (const daily of [day, { [SOL]: bucket(0) }, null]) {
    for (const percent of [100, 101]) {
      const high = daily === day;
      const r = run(['implement'], { ...options, daily, loads: { [SOL]: load(percent) },
        queue: { lanes: { [SOL]: { t: now, position: 0, state: 'ready' } } } });
      const { admission } = r.balance.candidates[0];
      assert.equal(admission.highPriority, high);
      assert.equal(admission.loadExceeded, !high && percent > 100);
      assert.equal(r.pick.account, admission.loadExceeded ? 'ttadk' : 'trae');
    }
  }
  const stale = run(['implement'], { ...options, loads: { [SOL]: load(101) }, sampledAt: now - 30 * min - 1 });
  assert.equal(stale.pick.account, 'ttadk');
  assert.equal(stale.balance.candidates[0].admission.highPriority, false);
  const fresh = run(['implement'], { ...options, loads: { [SOL]: load(101) }, sampledAt: now - 30 * min });
  assert.equal(fresh.pick.account, 'trae');
  assert.equal(fresh.balance.admission.highPriority, true);
  for (const expired of [false, true]) {
    const r = run(['implement'], { ...options, queue: queue(421, 0, now - 10 * min - Number(expired)) });
    assert.equal(r.pick.account, expired ? 'trae' : 'ttadk');
    assert.equal(traeEta(r).stalled, !expired);
  }

  // A paused or excluded model cannot be restored by favorable telemetry.
  const paused = path.join(tmp, 'paused'); fs.mkdirSync(paused);
  noteFailure(paused, `-32600: model \`${SOL}\` is unavailable because its metadata could not be resolved`, now, SOL);
  const pausePick = run(['implement'], { ...options, traeHome: paused });
  assert.equal(pausePick.pick.account, 'ttadk');
  assert.ok(pausePick.balance.candidates[0].reasons.includes('model paused'));
  assert.equal(run(['implement', '--exclude-account', 'trae'], options).pick.account, 'ttadk');
  const next = run(['implement', '--exclude-model', SOL]);
  // User 2026-12-07: “5.6-Sol 排到有优先额度的 Astra 之前吧”.
  assert.deepEqual([next.pick.account, next.pick.model], ['trae', 'gpt-5.6-sol']);
  for (const args of [['computer-use','--apps','com.example.calc'], ['implement-hard', '--security']]) {
    assert.equal(run(args).pick.account, 'ttadk', args.join(' '));
  }
  assert.equal(run(['implement', '--device-lease']).blocked, true);
  assert.equal(run(['implement'], { traeHealthy: false }).pick.account, 'ttadk');
  const countRetry = run(['implement','--failures','1']);
  assert.equal(countRetry.blocked, false);
  assert.ok(countRetry.pick.company && countRetry.pick.command);
  assert.match(countRetry.why.join('\n'), /assumed first category ladder rung/);

  // Burn crosses the reset boundary only with sufficient recent observations in the same quota period.
  const usage = { used: 330e6, limit: 500e6, resetsAt: now + 18 * h }, account = { name: 'ttadk', usage };
  const sample = (t, used, extra = {}) => ({ t, ttadk: { name: 'ttadk', ...usage, used, ...extra } });
  assert.equal(ttadkBurn([sample(now - 119 * min, 226e6)], account, now, now).beforeReset, true);
  assert.equal(ttadkBurn([sample(now - 9 * min, 320e6)], account, now, now), null);
  assert.equal(ttadkBurn([sample(now - 121 * min, 220e6)], account, now, now), null);
  assert.equal(ttadkBurn([sample(now - h, 330e6)], account, now, now).beforeReset, false);
  assert.equal(ttadkBurn([sample(now - h, 340e6)], account, now, now), null);
  assert.equal(ttadkBurn([sample(now - h, 220e6, { resetsAt: now + h })], account, now, now), null);
  assert.equal(ttadkBurn([sample(now - h, 220e6)], account, now - 31 * min, now), null);
  assert.equal(balanceFactors({ ttadk: account, model: SOL, trae: { quota: { sampledAt: now, daily: day }, load: { [SOL]: load(35) } },
    category: 'implement', stakes: 'normal', now }).eligible, false);

  // Replay reconstructed historical observations under current quality and readiness policy.
  // Historical low-priority traces often lack the evidence needed to confirm
  // a short start. Do not reverse those observed TTADK choices on a fake zero.
  const ttadkRows = [];
  const before = { ttadk: 0, trae: 0, main: 0 }, after = { ...before }, replay = { ttadk: 0, trae: 0 };
  let changed = 0;
  const solReset = Date.parse('2026-11-13T22:00:00Z');
  for (const row of evidence.rows) {
    before[row.account]++;
    if (!row.balance) { after[row.account]++; continue; }
    const b = row.balance, t = row.t;
    const daily = { [SOL]: bucket(t < solReset ? 0 : .995175625, t, t < solReset ? solReset : solReset + 24 * h),
      [ASTRA]: bucket(.6, t), [SOL56]: bucket(.94, t) };
    if (b.remainingShare != null) daily[b.model] = bucket(b.remainingShare, t,
      b.model === SOL ? daily[SOL].resetsAt : t + 8 * h);
    const loads = b.load ? { [SOL56]: load(b.load.percent, b.load.t), [b.model]: load(b.load.percent, b.load.t) }
      : b.model === ASTRA ? { [SOL56]: load(45, t) } : {};
    const args = [row.category, '--stakes', row.stakes, '--failures', String(row.failures)];
    if (row.impact) args.push('--impact', row.impact);
    if (row.security) args.push('--security');
    // Hold review eligibility constant when comparing historical lane choices.
    const r = run(reviewArgs(args, tmp), { t, daily: b.remainingShare === null && !b.bucketFree && !b.load ? null : daily,
      loads, ttShare: b.ttadkRemainingShare, burn: b.burn, projected: b.burn?.beforeReset === true,
      queue: b.queue ? { [b.family]: b.queue } : {} });
    if (r.pick.account === 'ttadk') ttadkRows.push(row.row);
    replay[r.pick.account]++; after[r.pick.account]++;
    if (r.pick.account !== row.account) changed++;
    if (r.pick.account === 'trae') assert.ok(!daily[r.pick.model]?.depleted || r.balance.freeNow || r.queuePatienceMin !== null, `row ${row.row} must prove free capacity or bound queue patience`);
  }
  // Row 20 is an explicitly requested review-high, no longer downgraded to optional review.
  assert.deepEqual(ttadkRows, [18,21,22,25,26,27,28,30,33,34,35,37,39,40,42,43,48,50,51,53,55,56,59]);
  assert.deepEqual(before, { ttadk: 49, trae: 11, main: 2 });
  assert.deepEqual(replay, { ttadk: 23, trae: 16 });
  assert.deepEqual(after, { ttadk: 35, trae: 25, main: 2 }); assert.equal(changed, 14);
  console.log(`PASS reconstructed evidence: 39 replayed rows -> ${replay.ttadk} TTADK / ${replay.trae} TRAE; 23 rows without snapshots retained; total ${after.ttadk} TTADK / ${after.trae} TRAE / ${after.main} personal; ${changed} transfers`);
  console.log('PASS queue and load thresholds, tier walking, quota freshness, tool scope, rejection logs and burn boundaries');
  if (process.env.BALANCE_REPLAY_TIMINGS === '1') console.log(`BALANCE_REPLAY_TIMINGS ${JSON.stringify({ calls: routeCalls, maxMs: Math.max(...routeTimings), totalMs: routeTimings.reduce((sum, ms) => sum + ms, 0) })}`);
} catch (error) {
  console.error(`\nBALANCE_REPLAY_FAILURE lastRouteCall=${routeCalls}; name=${error.name}; code=${error.code ?? 'none'}\n`);
  throw error;
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
