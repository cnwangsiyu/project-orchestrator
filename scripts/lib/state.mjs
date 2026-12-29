import { MODELHUB_MODEL, MODELHUB_TURNS, proxyUrl } from './responses-proxy-account.mjs';
import { readHubRuntime } from './hub-revision.mjs';
import { cappedHubTurnCount } from './hub-admission.mjs';
// state: read Claude's and every Codex account's usage, and derive the quota state that quota.mjs prints and route.mjs
// routes on. All quota policy lives here (POLICY, analyze, leanLines), so both scripts and the docs agree.
import { isNightMode } from './night-mode.mjs';
import { readProjectAliases } from './project-aliases.mjs';
import { accountRegistryPath, configuredPersonalAccounts, readAccountRegistry } from './personal-accounts.mjs';
import { policyModel, traePlanQuotaText } from './pipeline/common.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readPause, readPoolPauses, readModelPauses, liftAuthPause, poolOf, claimProbes, probeArgs, readTraeBrowserHealth, planExemptModels, planAllowsModel } from './trae-health.mjs';
import { modelPreference } from './pipeline/policy.mjs';
import { BALANCE, readTraeModels, freshLoad, readQueueState, companySnapshot, readQuotaHistory, ttadkBurn, freshTraeQuota, ttadkExpiringUnused, TTADK_EXPIRY_HINT } from './company-load.mjs';
import { normalizeTraeDaily } from './trae-quota-aliases.mjs';
import { withLock, writeJson as atomicJson } from './shared-file.mjs';
import { readHubState } from './hub-state.mjs';
import { loginToolProblem, loginToolProblemText, probeCompanyLogin } from './company-login.mjs';
import { nodeCliCommand, nodeCliEnv } from './node-cli-env.mjs';
import { activePersonalProviderDenial } from './main-provider-denial.mjs';
import { PERSONAL_LAUNCH_HEADROOM, PERSONAL_DEADLINE_TIE_H, personalLaunchChoice } from './personal-launch.mjs';
import { activePersonalPriority, personalPriorityGuard, windowIncludes } from './pipeline/personal-priority.mjs';
import { weeklyProjection } from './pipeline/quota.mjs';
import { hubBroken, readCodexUsage, readPersonalCodexQuota, codexLoginExpired, expiredCodexQuota } from './codex-quota.mjs';
export { hubBroken, PANIC_WINDOW_MIN, recentPanic } from './codex-quota.mjs';
import { providerAllowed, readWorkerProviders, switchLine } from './worker-providers.mjs';
export { withLock } from './shared-file.mjs';

export const now = Date.now();

// ---- Claude ----
// Epoch ms of a wall-clock time in an IANA zone (no library: correct the UTC guess by the zone's offset).
const zoned = (y, mo, d, h, mi, tz) => {
  const guess = Date.UTC(y, mo, d, h, mi);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(new Date(guess)).map((p) => [p.type, Number(p.value)]));
  return guess - (Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute) - guess);
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// "Nov 3 at 9am (America/Los_Angeles)", "4:30pm (America/Los_Angeles)" → epoch ms, or null.
const parseReset = (s) => {
  const m = s.match(/^(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:,)?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i);
  if (!m) return null;
  const [, mon, day, hh, mm = '0', ampm, tz] = m;
  const h = (Number(hh) % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
  try {
    const today = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' })
      .formatToParts(new Date(now)).map((p) => [p.type, Number(p.value)]));
    let t;
    if (mon) {
      const mo = MONTHS.indexOf(mon.toLowerCase());
      if (mo < 0) return null;
      t = zoned(today.year, mo, Number(day), h, Number(mm), tz);
      if (t < now - 86400000) t = zoned(today.year + 1, mo, Number(day), h, Number(mm), tz);
    } else {
      t = zoned(today.year, today.month - 1, today.day, h, Number(mm), tz);
      if (t < now) t += 86400000;
    }
    return t;
  } catch { return null; }
};

const readClaude = () => {
  const out = execFileSync(nodeCliCommand('claude', process.env, os.tmpdir()), ['-p', '/usage'], { encoding: 'utf8', timeout: 90000, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], env: nodeCliEnv() });
  const windows = [];
  for (const line of out.split('\n')) {
    // Other segments, such as "day 7 of 7", can sit between the share and the reset.
    const m = line.match(/^\s*Current (.+?):\s*(\d+(?:\.\d+)?)% used((?:\s*·.*)?)$/);
    if (!m) continue;
    const reset = m[3].split('·').map(part => part.trim()).find(part => /^resets\s/i.test(part))?.replace(/^resets\s+/i, '');
    const label = m[1].replace(/\s+/g, ' ');
    const windowMins = /session/i.test(label) ? 300 : /week/i.test(label) ? 10080 : null;
    // A window for one model only (e.g. "week (Fable)") doesn't limit other work, so it doesn't decide the status.
    const scoped = /\((?!all models)[^)]*\)/i.test(label);
    windows.push({ label, used: Number(m[2]), resetsAt: reset ? parseReset(reset) : null, windowMins, scoped });
  }
  if (!windows.length) throw new Error('no usage lines in `claude -p /usage` output');
  return windows;
};

// ---- Codex accounts ----
// Each account is a profile in the accounts file: its own CODEX_HOME (own login) and own hub, so accounts run side by
// side. Without the file there is one profile, `main` (~/.codex, the default hub). The file also keeps each account's
// last reading; an account whose hub is down is projected from it (windows roll over at their reset).
export const SHARED = path.join(os.homedir(), '.claude', 'orchestrator', '_shared');
export const ACCOUNTS = accountRegistryPath();
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'codex-worker.mjs');
export const MAIN_PROFILE = { home: path.join(os.homedir(), '.codex'), hub: 'ws://127.0.0.1:47321' };

const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const writeJson = (f, v) => atomicJson(f, v, 1);
export const readProfiles = () => {
  // A corrupt registry is not an unconfigured device. Retry a racing replacement, but never overwrite it with main.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const reg = readAccountRegistry(ACCOUNTS);
      if (!Object.keys(reg).length) reg.main = { ...MAIN_PROFILE };
      return reg;
    } catch (e) {
      if (e.code === 'ENOENT') return { main: { ...MAIN_PROFILE } };
      if (attempt) throw Error(`account registry unreadable (${e.code ?? 'invalid JSON/schema'})`);
    }
  }
};
// The Codex model catalog (`codex debug models`) as the main ChatGPT account sees it. Each home lists different models
// (TTADK's gateway lists its own), so the caller's CODEX_HOME must not leak in: the nightly TTADK worker inherits
// TTADK's, and on 2026-11-08 that saved TTADK's 18 models as the main baseline. review-data compares against main.
export const codexCatalog = ({ reg = readProfiles(), env = process.env } = {}) => {
  const home = reg.main?.home ?? MAIN_PROFILE.home;
  try {
    const raw = execFileSync(nodeCliCommand('codex', env), ['debug', 'models'], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'], env: nodeCliEnv({ ...env, CODEX_HOME: home }) });
    const j = JSON.parse(raw.slice(raw.indexOf('{')));
    return { home, codex: (j.models ?? j).filter((m) => m.visibility !== 'hide').map((m) => ({ slug: m.slug, desc: m.description, ctx: m.context_window, efforts: (m.supported_reasoning_levels ?? []).map((x) => x.effort ?? x) })) };
  } catch (e) { return { home, codex: [], codexError: String(e.message).split('\n')[0] }; }
};
export const updateProfiles = (fn) => withLock(ACCOUNTS, () => { const reg = readProfiles(); fn(reg); writeJson(ACCOUNTS, reg); return reg; });

// Identity is public registry metadata, supplemented by the hub's usage account id. An unreachable hub leaves
// login state unknown; never inspect credential files to distinguish an outage from a missing login.
const cachedIdentity = (prof) => ({ id: prof.id ?? null, email: prof.email ?? null,
  plan: prof.plan ?? null, loggedIn: prof.loggedIn ?? null });
const rollForward = (acc) => {
  const windows = (acc.windows ?? []).map((w) => {
    let { used, resetsAt } = w;
    while (resetsAt && w.windowMins && resetsAt <= now) { used = 0; resetsAt += w.windowMins * 60000; }
    return { ...w, used, resetsAt };
  });
  const all = acc.resets?.credits ?? [];
  const credits = all.filter((c) => !c.expiresAt || c.expiresAt > now);
  return { ...acc, windows, resets: acc.resets ? { count: Math.max(0, (acc.resets.count ?? 0) - (all.length - credits.length)), credits } : null };
};
// ---- TTADK daily token quota (LLMBox) ----
// TTADK's own dashboard number: GET /api/v1/user/quota on the LLMBox gateway, which wants a short-lived token in
// `x-jwt-token` (the dashboard's header). The ttadk CLI mints and prints one itself (`ttadk auth token jwt`), so this
// reader never opens a credential file: it asks the CLI, uses the value in memory for one read-only request and drops it.
// Any failure leaves `usage:null` and a short `usageError`; nothing here changes TTADK's health or routing. This is the
// user-approved 2026-11-13 exception to the credential rule, scoped to this query inside quota.mjs/state.mjs.
export const TTADK_QUOTA_URL = 'https://llmbox-global.byteintl.net/api/v1/user/quota';
export const TTADK_DAILY_RESET_UTC_HOUR = 16;
export const ttadkQuotaUrl = (env = process.env) => env.TTADK_QUOTA_URL?.trim() || TTADK_QUOTA_URL;
const quotaNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v
  : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
// ISO string, epoch seconds or epoch ms → epoch ms (null when unreadable).
const quotaWhen = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? v : v > 1e9 ? v * 1000 : null;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : quotaWhen(Number(v));
  }
  return null;
};
const quotaRound = (x) => Math.round(x * 10) / 10;
const quotaBucket = (raw, index) => {
  const used = quotaNum(raw.used ?? raw.tokens_used);
  const limit = quotaNum(raw.limit ?? raw.tokens_limit ?? raw.quota);
  const resetsAt = quotaWhen(raw.resets_at ?? raw.resetsAt ?? raw.reset_at ?? raw.resetAt ?? raw.reset);
  const label = [raw.window, raw.period, raw.kind, raw.type, raw.name, raw.label, raw.scope, raw.interval]
    .filter((x) => typeof x === 'string' && x.trim()).join(' ').trim() || null;
  const rawUtil = quotaNum(raw.utilization ?? raw.utilisation ?? raw.used_percent ?? raw.percent);
  return { index, label, used, limit, resetsAt,
    // Compute from the numbers when both are there; else take the API's share (0–1, or already a percent).
    utilization: used != null && limit ? quotaRound((used / limit) * 100)
      : rawUtil == null ? null : quotaRound(rawUtil <= 1 ? rawUtil * 100 : rawUtil),
    remaining: used != null && limit != null ? Math.max(0, limit - used) : null,
    // A window/period that says day is the daily quota; the documented 16:00 UTC reset is the other tell.
    daily: /\bdaily\b|\bday\b|\b24\s*h(?:ours?)?\b|per[-_ ]?day/i.test(label ?? ''),
    atDailyReset: resetsAt != null && new Date(resetsAt).getUTCHours() === TTADK_DAILY_RESET_UTC_HOUR && new Date(resetsAt).getUTCMinutes() === 0 };
};
// Pick the daily bucket by its fields, never by position: the one marked day/daily, and among several plausible ones
// the one resetting at 16:00 UTC. Every bucket is kept (minimal fields) so a caller can see what came back.
export const selectDailyQuota = (payload) => {
  const list = Array.isArray(payload) ? payload : payload?.quotas ?? payload?.data ?? null;
  if (!Array.isArray(list)) return { usage: null, error: 'llmbox quota response has no quotas array' };
  const buckets = list.filter((b) => b && typeof b === 'object').map(quotaBucket);
  if (!buckets.length) return { usage: null, error: 'llmbox quota response lists no quotas' };
  const minimal = buckets.map((b) => ({ label: b.label, used: b.used, limit: b.limit, utilization: b.utilization,
    resetsAt: b.resetsAt ? new Date(b.resetsAt).toISOString() : null }));
  const daily = buckets.filter((b) => b.daily), at16 = buckets.filter((b) => b.atDailyReset);
  let pick = null;
  if (buckets.length === 1) pick = buckets[0];
  else if (daily.filter((b) => b.atDailyReset).length === 1) pick = daily.find((b) => b.atDailyReset);
  else if (at16.length === 1) pick = at16[0];
  else if (daily.length === 1) pick = daily[0];
  const usage = { used: pick?.used ?? null, limit: pick?.limit ?? null, remaining: pick?.remaining ?? null,
    utilization: pick?.utilization ?? null, resetsAt: pick?.resetsAt ?? null, source: 'llmbox', buckets: minimal };
  if (!pick) return { usage, error: `cannot tell which of ${buckets.length} llmbox quota buckets is the daily one` };
  if (pick.utilization == null) return { usage, error: 'the daily llmbox quota bucket has no utilization' };
  return { usage, error: null };
};
// One read-only request; the token lives only in this call's headers. Returns {usage, error, status}; never throws.
export const fetchTtadkQuota = async ({ token, header = 'x-jwt-token', url = ttadkQuotaUrl(), fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) => {
  if (!token) return { usage: null, status: null, error: 'no TTADK token' };
  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json', [header]: token }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const what = `${e?.name ?? ''} ${e?.message ?? ''}`;
    return { usage: null, status: null, error: /timeout|abort/i.test(what) ? `llmbox timed out after ${timeoutMs}ms` : 'llmbox request failed (network)' };
  }
  if (!res.ok) return { usage: null, status: res.status, error: `llmbox HTTP ${res.status}` };
  let body;
  try { body = await res.json(); } catch { return { usage: null, status: res.status, error: `llmbox returned non-JSON (HTTP ${res.status})` }; }
  const { usage, error } = selectDailyQuota(body);
  return { usage, status: res.status, error };
};
// readTtadk is synchronous (route.mjs reads the state without awaiting), so the request runs in a child node process;
// the token goes in over stdin, never argv. The child imports this module so parsing stays in one place.
const QUOTA_CHILD = `
import { readFileSync } from 'node:fs';
const { fetchTtadkQuota } = await import(${JSON.stringify(import.meta.url)});
process.stdout.write(JSON.stringify(await fetchTtadkQuota(JSON.parse(readFileSync(0, 'utf8')))));
`;
const quotaViaChild = (token, header) => {
  try {
    const raw = execFileSync(process.execPath, ['--network-family-autoselection-attempt-timeout=2000', '--input-type=module', '-e', QUOTA_CHILD], { input: JSON.stringify({ token, header, url: ttadkQuotaUrl() }),
      encoding: 'utf8', timeout: 7000, maxBuffer: 4 << 20, stdio: ['pipe', 'pipe', 'ignore'] });
    return JSON.parse(raw);
  } catch (e) { return { usage: null, status: null, error: `quota query failed (${e?.code === 'ETIMEDOUT' ? 'timeout' : 'child error'})` }; }
};
// A short-lived token from the CLI itself, never from the credential store directly; stdout is parsed and dropped.
const ttadkToken = (bin, kind) => {
  try {
    const j = JSON.parse(execFileSync(bin, ['auth', 'token', kind, '-f', 'json'], { encoding: 'utf8', timeout: 30000, maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'ignore'], env: nodeCliEnv() }));
    return typeof j.token === 'string' && j.token.trim() ? j.token.trim() : null;
  } catch { return null; }
};
// The dashboard's x-jwt-token first; LLMBox's own CLI auth (Authorization: Bearer at-<sso>) only if that is rejected.
// Hub liveness is the app-server's own HTTP health endpoint. `list` walks the thread-history database and can take longer
// than its probe budget on a busy account (2026-11-15: TTADK's 518 MB history made every probe time out, so routing
// treated a healthy company account as unknown and asked for personal quota). `list` stays best-effort for the count.
const hubHealthy = (hub) => {
  if (process.env.HUB_HEALTH_PROBE === '0' || typeof hub !== 'string' || !/^ws:\/\//.test(hub)) return false;
  try {
    const code = execFileSync('/usr/bin/curl', ['-s', '-m', '3', '-o', '/dev/null', '-w', '%{http_code}', hub.replace(/^ws/, 'http').replace(/\/$/, '') + '/healthz'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return code.trim() === '200';
  } catch { return false; }
};
const readTtadkUsage = (bin) => {
  const tries = [];
  const jwt = ttadkToken(bin, 'jwt');
  if (jwt) {
    const r = quotaViaChild(jwt, 'x-jwt-token');
    if (r.usage) return { usage: r.usage, usageError: r.error ?? null };
    tries.push(`jwt/x-jwt-token: ${r.error}`);
    if (r.status !== 401 && r.status !== 403) return { usage: null, usageError: tries.join('; ') };
  } else tries.push('jwt: ttadk auth token jwt printed no token');
  const sso = ttadkToken(bin, 'sso');
  if (!sso) { tries.push('sso: ttadk auth token sso printed no token'); return { usage: null, usageError: tries.join('; ') }; }
  const r = quotaViaChild(`Bearer at-${sso.replace(/^at-/, '')}`, 'authorization');
  if (r.usage) return { usage: r.usage, usageError: r.error ?? null };
  tries.push(`sso/authorization: ${r.error}`);
  return { usage: null, usageError: tries.join('; ') };
};
// A TTADK (company gateway) account has no ChatGPT rate-limit windows: what matters is whether it works right now — the
// ttadk CLI present, its SSO session active, the gateway listing the models, the hub up — and how many turns it runs.
const readTtadk = (name, prof, { routing = false } = {}) => {
  const out = { name, kind: 'ttadk', home: prof.home, hub: prof.hub, browser: !!prof.browser, chromePlugin: prof.chromePlugin ?? null,
    models: prof.models ?? [], windows: [], resets: null, healthy: false, reason: null, live: false, active: 0, ssoExpiresAt: null, email: prof.email ?? null,
    // Web search through the local proxy every TTADK call goes through (codex-worker starts it on demand); searchLive:
    // the proxy answers now.
    search: !!prof.searchPort, searchLive: false,
    // Best-effort daily token quota from LLMBox (see the approved exception above); display-only, never routing.
    usage: null, usageError: null, companyLogin: null };
  const bin = prof.ttadkBin;
  ({ login: out.companyLogin, problem: out.companyLoginProblem } = probeCompanyLogin('ttadk', bin, { timeout: 30000 }));
  if (!out.companyLogin) { out.statusReadFailed = true; out.reason = loginToolProblemText(out.companyLoginProblem); return out; }
  out.ssoExpiresAt = out.companyLogin.expiresAt;
  if (out.companyLogin.state !== 'active') {
    out.reason = `TTADK SSO ${out.companyLogin.state === 'expired' ? 'login expired' : 'not logged in'} (the user runs \`! ttadk auth login sso\`)`;
    return out;
  }
  // The dashboard's own number, read best-effort; a failure is recorded and changes nothing else.
  try { if (!routing) { const q = readTtadkUsage(bin); out.usage = q.usage; out.usageError = q.usageError; } } catch { out.usageError = 'quota read failed'; }
  try {
    const mj = JSON.parse(execFileSync(bin, ['models', '-f', 'json'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'], env: nodeCliEnv() }));
    const ms = Array.isArray(mj) ? mj : mj?.models;
    if(!Array.isArray(ms)||ms.some(m=>!m||typeof m.id!=='string')) throw Error('incomplete TTADK catalog');
    out.models = ms.filter((m) => (m.availableAgents ?? []).includes('codex') && m.realtimeHealth?.tier !== 'unhealthy').map((m) => m.id);
  } catch { out.catalogError = 'TTADK models read failed; retaining the registered catalog'; }
  const qualified=new Set(['light','normal','hard'].flatMap(tier=>modelPreference({category:'analysis',tier,contentLabels:[]},{kind:'ttadk'}))
    .concat(modelPreference({category:'image-read',tier:'normal',contentLabels:[]},{kind:'ttadk'}),['kimi-k3']));
  if (!out.models.some(id=>qualified.has(policyModel(id)))) {
    if (out.catalogError) out.statusReadFailed = true;
    out.reason = 'the TTADK gateway lists no usable qualified Codex model'; return out;
  }
  out.healthy = true;
  // Token quota used up (the proxy records it; see ttadk-search-proxy.mjs): unusable until the reset, for every model.
  try {
    const q = JSON.parse(fs.readFileSync(path.join(prof.home, 'quota-limit.json'), 'utf8'));
    if (q.resetsAt > now) {
      out.healthy = false; out.quotaOut = { kind: q.kind, resetsAt: q.resetsAt };
      out.reason = `its ${q.kind} token quota is used up (shared by all models; about 500M tokens a day); resets ${fmt(q.resetsAt)}`;
    }
  } catch {}
  try {
    if (hubHealthy(prof.hub)) out.live = true; // fast path; routing then skips the slow list below
    if (routing && out.live) {
      const broken=hubBroken(name,prof);
      return broken ? {...out,healthy:false,hubBroken:broken,reason:broken.why} : out;
    } // usage already proved the hub transport
    const list = execFileSync(process.execPath, [WORKER, '--account', name, 'list', '--limit', routing ? '3' : '60'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    out.live = true;
    out.active = list.split('\n').filter((l) => l.split('\t')[2] === 'active').length;
  } catch { if (!routing && !hubHealthy(prof.hub)) out.live = false; if(routing&&!out.live) out.statusReadFailed=true; }
  const broken = out.live ? hubBroken(name, prof) : null;
  if (broken) { out.healthy = false; out.hubBroken = broken; out.reason = `its hub answers but can't start threads (${broken.why}); restart it ${broken.fix}`; }
  if (out.search) {
    try { out.searchLive = execFileSync('curl', ['-s', '-m', '2', `http://127.0.0.1:${prof.searchPort}/__health`], { encoding: 'utf8', timeout: 5000 }).includes('ttadk-search-proxy'); } catch {}
  }
  return out;
};
// ---- TRAE's own quota (user-approved 2026-11-13) ----
// The hub answers `model/internalUsage/read` (read-only, no model request) with one daily bucket per quotaKey plus the
// aggregate weekly pool; `model/list` maps model ids to their quotaKey (null for Seed, DeepSeek and older GPTs, which
// have no daily bucket). Amounts are strings, times unix seconds. A depleted daily bucket is what puts that model in
// TRAE's low-priority queue (`queue/status` modelQuotaLowPriority); route.mjs prefers another eligible model for new work.
// `codex-worker --account trae usage` output → {sampledAt, daily:{<model id>:{used,limit,remaining,depleted,resetsAt}}, weekly}, or null.
export const traeQuota = (payload, sampledAt = Date.now()) => {
  if (!payload || typeof payload !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const when = (v) => { const n = num(v); return n == null ? null : n > 1e12 ? n : n * 1000; };
  const bucket = (used, limit, remaining, depleted, resetsAt) => {
    const rem = remaining ?? (used != null && limit != null ? Math.max(0, limit - used) : null);
    return { used, limit, remaining: rem, depleted: depleted === true || (rem != null && rem <= 0), resetsAt };
  };
  const byKey = {};
  for (const b of Array.isArray(payload.dailyUsage) ? payload.dailyUsage : []) {
    if (!b || !b.quotaKey) continue;
    byKey[b.quotaKey] = { ...bucket(num(b.quotaUsed), num(b.quotaLimit), num(b.quotaRemaining), b.isDepleted, when(b.resetTime)), quotaKey: b.quotaKey };
  }
  // The router knows models by id (lower-case), TRAE by quotaKey: invert modelQuotas; a bucket without a model keeps its key.
  const modelOf = {};
  for (const [model, key] of Object.entries(payload.modelQuotas ?? {})) if (key) modelOf[key] = String(model).toLowerCase();
  const daily = Object.fromEntries(Object.entries(byKey).map(([key, b]) => [modelOf[key] ?? key, b]));
  const u = payload.usage ?? null, limit = num(u?.quota_limit), remaining = num(u?.quota_remaining);
  const weekly = u ? bucket(limit != null && remaining != null ? Math.max(0, limit - remaining) : null, limit, remaining, u.is_depleted, when(u.reset_time)) : null;
  if (!Object.keys(daily).length && !weekly) return null;
  return { sampledAt, daily: normalizeTraeDaily(daily), weekly };
};
// A TRAE CLI account (codex-worker trae-setup): the company's agent CLI with its own model pool, used after TTADK and
// before personal quota (user, 2026-11-08). Healthy = the CLI present, logged in, a nonempty catalog, the hub sound.
const readTrae = (name, prof, { routing = false } = {}) => {
  const browserHealth = account => ({ ...account, ...(account.live ? readTraeBrowserHealth(name, prof) : { traeBrowser: false, browserError: 'TRAE hub is not reachable' }) });
  const out = { name, kind: 'trae', home: prof.home, hub: prof.hub, browser: false, traeBrowser: traeBrowserReady(), chromePlugin: null, models: prof.models ?? Object.keys(prof.modelIds ?? {}), modelIds: prof.modelIds ?? {},
    windows: [], resets: null, healthy: false, reason: null, live: false, active: 0, email: null, search: true, searchLive: true,
    // Per-model daily buckets guide route.mjs model choice; they never pause the account or cap concurrency.
    quota: null, quotaError: null, load: {}, companyLogin: null };
  const bin = prof.bin;
  ({ login: out.companyLogin, problem: out.companyLoginProblem } = probeCompanyLogin('trae', bin, { timeout: 30000 }));
  if (!out.companyLogin) { out.statusReadFailed = true; out.reason = loginToolProblemText(out.companyLoginProblem); return out; }
  if (out.companyLogin.state !== 'active') {
    out.reason = `TRAE CLI ${out.companyLogin.state === 'expired' ? 'login expired' : 'not logged in'} (the user runs \`! traecli login --sso\`)`;
    return out;
  }
  if (!routing) liftAuthPause(prof.home); // routing observations cannot clear restrictions
  // Its own daily buckets and weekly pool, read best-effort; a failure is recorded and changes nothing else.
  try {
    const u = JSON.parse(execFileSync(process.execPath, [WORKER, '--account', name, 'usage'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }));
    if (routing) out.live = true;
    out.quota = traeQuota(u);
    if (!out.quota) out.quotaError = 'TRAE usage listed no daily bucket or weekly pool';
  } catch (e) { out.quota = null; out.quotaError = `TRAE usage read failed (${String(e.stderr || e.message).trim().split('\n')[0]})`; }
  // Keep the last known catalog when the new load query fails; telemetry is not account health.
  let catalogError = null;
  try {
    const catalog = readTraeModels(bin);
    out.load = catalog.load;
    catalogError = catalog.error ?? null;
    if (Object.keys(catalog.modelIds).length) { out.modelIds = catalog.modelIds; out.models = Object.keys(out.modelIds); }
  } catch { catalogError = 'TRAE models/load read failed'; }
  if (catalogError) {
    out.quotaError = [out.quotaError, catalogError].filter(Boolean).join('; ');
    if (!out.models.length) return { ...out, stateUnknown: true, reason: `company account state unknown (${catalogError})` };
  }
  // A catalog is account health, not task capacity. route.mjs applies the tier/vision/model-fit policy.
  if (!out.models.length) { out.reason = 'TRAE CLI lists no models'; return out; }
  out.healthy = true;
  // Paused after repeated or hard worker failures (lib/trae-health.mjs): unavailable until the pause ends.
  const pause = readPause(prof.home);
  out.healthState=pause?.status==='UNKNOWN'?'UNKNOWN':'KNOWN';
  if (pause?.status==='UNKNOWN'&&!pause.missing) {out.healthy=false;out.reason=pause.reason;}
  else if (pause&&pause.status!=='UNKNOWN'&&pause.kind!=='plan-quota') { out.healthy = false; out.paused = pause; out.reason = `paused until ${fmt(pause.pausedUntil)} after worker failures (${pause.reason})`; }
  try {
    if (hubHealthy(prof.hub)) out.live = true; // fast path; routing then skips the slow list below
    if (routing && out.live) {
      const broken=hubBroken(name,prof);
      return browserHealth(broken ? {...out,healthy:false,hubBroken:broken,reason:broken.why} : out);
    } // usage already proved the hub transport
    const list = execFileSync(process.execPath, [WORKER, '--account', name, 'list', '--limit', routing ? '3' : '60'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    out.live = true;
    out.active = list.split('\n').filter((l) => l.split('\t')[2] === 'active').length;
  } catch { if (!routing && !hubHealthy(prof.hub)) out.live = false; }
  const broken = out.live ? hubBroken(name, prof) : null;
  if (broken) { out.healthy = false; out.hubBroken = broken; out.reason = `its hub answers but can't start threads (${broken.why}); restart it ${broken.fix}`; }
  return browserHealth(out);
};
// A ChatGPT Codex home can drive Chrome and desktop apps when its config has the node_repl MCP server with the browser
// service — written by `codex-worker browser-setup`, or by the ChatGPT app itself on its own home (~/.codex), which then
// has no `browser` mark in the accounts file (2026-11-10: the MacBook's orchestrators sent all browser work to Claude).
export const codexBrowserReady = (home) => {
  try {
    const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    return /^\[mcp_servers\.node_repl\]/m.test(toml) && /NODE_REPL_TRUSTED_SERVICES[^\n]*browser/.test(toml);
  } catch { return false; }
};
// TRAE cannot use the ChatGPT browser/desktop runtime. It can drive web pages in the user's Chrome through the
// Playwright Extension bridge when the user-created pairing-token file exists. Capability detection never reads it.
export const traeBrowserReady = () => fs.existsSync(process.env.PLAYWRIGHT_EXTENSION_TOKEN_FILE
  || path.join(os.homedir(), '.trae', 'playwright-extension-token'));
const chromePluginOf = (home) => {
  // The app's own unpacked copy first: it matches the app's node_repl (see codex-worker, findChromePlugin).
  for (const d of [path.join(os.homedir(), '.codex', '.tmp', 'bundled-marketplaces', 'openai-bundled', 'plugins'), path.join(home, 'plugins', 'cache')]) {
    try {
      if (fs.existsSync(path.join(d, 'chrome', 'scripts', 'browser-client.mjs'))) return path.join(d, 'chrome');
      for (const m of fs.readdirSync(d)) for (const v of fs.readdirSync(path.join(d, m, 'chrome')).sort().reverse())
        if (fs.existsSync(path.join(d, m, 'chrome', v, 'scripts', 'browser-client.mjs'))) return path.join(d, m, 'chrome', v);
    } catch {}
  }
  return null;
};
// Router acquisition uses normal authenticated status interfaces only. It does
// not export a token, lift restrictions, claim probes or persist profile changes.
function readModelhub(name, profile) {
  const base = proxyUrl(profile), home = os.homedir();
  const maxTurns = profile.maxTurns ?? MODELHUB_TURNS;
  const out = { name, kind: 'modelhub', home: profile.home, hub: profile.hub, models: [MODELHUB_MODEL],
    search: true, searchLive: false, healthy: false, live: false, active: 0, maxTurns };
  let status;
  try {
    status = JSON.parse(execFileSync('/usr/bin/curl', ['-fsS', '-m', '2', base + '/__modelhub/status'],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return { ...out, reason: 'supervised ModelHub proxy is unavailable' }; }
  Object.assign(out, { modelhub: status, searchLive: !status.unavailable, live: hubHealthy(profile.hub) });
  if (out.live) {
    try { out.active = cappedHubTurnCount(home, profile.hub, readHubRuntime(home, name)); }
    catch { out.live = false; }
  }
  out.reason = status.unavailable || (!out.live ? 'supervised ModelHub hub is unavailable' : null)
    || (status.pausedUntil > Date.now() ? 'ModelHub provider cooldown' : null)
    || (out.active >= maxTurns ? 'ModelHub turn slots are full' : null);
  out.healthy = out.reason === null;
  if (status.pausedUntil > Date.now()) out.quotaOut = { resetsAt: status.pausedUntil };
  return out;
}

export const readRoutingAccount = (name, prof) => {
  if (prof.kind === 'modelhub') return readModelhub(name, prof);
  if (prof.kind === 'trae') return readTrae(name, prof, { routing: true });
  if (prof.kind === 'ttadk') return readTtadk(name, prof, { routing: true });
  return readPersonalCodexQuota(name, prof);
};
export const readRoutingClaude = readClaude;
const companyProfiles = (reg) => Object.entries(reg).filter(([, p]) => p.kind === 'ttadk' || p.kind === 'trae')
  .map(([name, p]) => ({ name, kind: p.kind }));
const unknownCompany = (name, prof, error) => ({ name, kind: prof.kind, home: prof.home, hub: prof.hub,
  models: prof.models ?? [], windows: [], resets: null, healthy: false, live: false, stateUnknown: true,
  reason: `company account state unknown (${error})`, stateError: error });
const companyUnknown = (data, registered) => registered.filter((p) => {
  const a = data?.codexAccounts?.find((a) => a.name === p.name && a.kind === p.kind);
  return !a || a.stateUnknown || typeof a.healthy !== 'boolean';
});
const readCodexAll = (reg, errors) => {
  const accounts = [], updates = {};
  // Provider calls can exceed the shared lock's 10 s wait / 30 s stale age. Read first; lock only the short merge.
  for (const [name, prof] of Object.entries(reg)) {
    if (prof.kind === 'modelhub') {
      accounts.push({ ...readModelhub(name, prof), seenAt: Date.now() });
      continue;
    }
    if (prof.kind === 'ttadk' || prof.kind === 'trae') {
      try {
        const t = prof.kind === 'ttadk' ? readTtadk(name, prof) : readTrae(name, prof);
        if (!t.stateUnknown && !t.statusReadFailed) updates[name] = { models: t.models, seenAt: now,
          ...(prof.kind === 'ttadk' ? { email: t.email } : { modelIds: t.modelIds }) };
        accounts.push({ ...t, seenAt: Date.now() });
      } catch (e) {
        const error = `account read failed (${e.code ?? 'query error'})`;
        errors[`codex:${name}`] = error;
        accounts.push({ ...unknownCompany(name, prof, error), seenAt: Date.now() });
      }
      continue;
    }
    const identity = cachedIdentity(prof);
    try {
      const u = readCodexUsage(name, 30000);
      updates[name] = { id: u.id ?? identity.id, email: !u.id || !identity.id || identity.id === u.id ? identity.email : null,
        plan: u.plan ?? identity.plan, seenAt: now, windows: u.windows, resets: u.resets, unlimited: u.unlimited };
      // A broken hub still answers `usage`; count it as not live so routing prefers a working hub, and say how to fix it.
      const broken = hubBroken(name, prof);
      const browser = !!prof.browser || codexBrowserReady(prof.home);
      accounts.push({ name, live: !broken, ...prof, ...updates[name], browser, chromePlugin: prof.chromePlugin ?? (browser ? chromePluginOf(prof.home) : null),
        allowed: u.allowed, staleHub: false, identitySource: u.id ? 'hub' : 'registry', hubBroken: broken });
    } catch (e) {
      if (e.code === 'CODEX_LOGIN_EXPIRED') {
        accounts.push({ ...prof, ...expiredCodexQuota, name, seenAt: Date.now() });
        continue;
      }
      const error = String(e.stderr || e.message).trim().split('\n')[0];
      accounts.push(prof.windows ? { ...rollForward(prof), name, live: false, error, loggedIn: identity.loggedIn, identitySource: 'registry' }
        : { name, live: false, error, ...identity, identitySource: 'registry', home: prof.home, hub: prof.hub, windows: null, resets: null });
    }
  }
  if (Object.keys(updates).length) try {
    updateProfiles((current) => {
      for (const [name, fields] of Object.entries(updates)) {
        const p = current[name], before = reg[name];
        if (p && p.kind === before.kind && p.home === before.home && p.hub === before.hub && !(p.seenAt > fields.seenAt))
          current[name] = { ...p, ...fields };
      }
    });
  } catch (e) { errors.registryWrite = String(e.message).split('\n')[0]; }
  return accounts;
};

// ---- reading, with a shared 10-minute cache and a 48-hour history for recent burn rates ----
const TTL_MS = 10 * 60 * 1000;
export const CACHE = process.env.QUOTA_CACHE || path.join(SHARED, 'quota.json');
export const QUOTA_LOG = process.env.QUOTA_LOG_FILE || path.join(SHARED, 'quota-log.jsonl');
export const ROUTE_LOG = process.env.ROUTE_LOG_FILE || path.join(process.env.RULES_SHARED || SHARED, 'route-log.jsonl');
// Outcome ↔ routing-decision join, shared by outcome.mjs and review-data.mjs so both read the log the same way.
// Reviews (NAME-R, review / second-opinion rows) are checks of a task, not attempts at it: their own automatic seat records carry review yield and are excluded from author metrics.
export const isReviewDecision = (r) => ['review', 'review-high', 'adversarial', 'second-opinion'].includes(r.category) || r.reviewRun === true || r.role === 'second' || /-R\d*$/.test(r.name ?? '');
// Names are compared without a leading "<project>-" (orchestrators write both T17 and lynx-view-T17). A decision belongs to
// an outcome when its name is the outcome's name or derives from it (NAME-fix1, NAME-r2, NAME-<subtask>).
// Model comparisons count code rework only: rework whose recorded cause is spec, process, infra or scope is not the
// model's (rework retro 2026-11-10, user-approved). Records without a cause (older ones) count as before.
export const modelView = (o) => (o.result === 'rework' && o.cause && o.cause !== 'code' ? { ...o, nonCodeRework: true, rounds: null } : o);
export const effectiveFirst = (o) => o.actual?.[0] ?? o.first;
export const effectiveAccepted = (o) => o.actual?.at(-1) ?? o.accepted;
// ---- TRAE CLI vs native Codex (user, 2026-11-08: measure whether TRAE's Codex fork does worse with the same model) ----
// The harness a Codex attempt ran on: 'trae' for the TRAE CLI account, 'codex' for every other Codex account (TTADK and
// the ChatGPT accounts run the official Codex CLI), 'claude' for Claude.
export const harnessOf = (pick, profiles = {}) => {
  if (!pick) return null;
  if (pick.vendor !== 'codex') return pick.vendor;
  return profiles[pick.account]?.kind === 'trae' || pick.account === 'trae' ? 'trae' : 'codex';
};
// Fisher's exact test, two-sided, on the 2x2 table [[a, b], [c, d]] (first-pass vs not, per harness).
export const fisherExact = (a, b, c, d) => {
  const lf = (n) => { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; };
  const r1 = a + b, r2 = c + d, c1 = a + c, n = r1 + r2;
  const p = (x) => Math.exp(lf(r1) + lf(r2) + lf(c1) + lf(n - c1) - lf(n) - lf(x) - lf(r1 - x) - lf(c1 - x) - lf(r2 - c1 + x));
  const p0 = p(a); let sum = 0;
  for (let x = Math.max(0, c1 - r2); x <= Math.min(r1, c1); x++) { const px = p(x); if (px <= p0 * (1 + 1e-7)) sum += px; }
  return Math.min(1, sum);
};
// Compare outcomes of the same model on TRAE vs native Codex, by first attempt: per model, and per model + category.
// Only like-for-like rows are compared (same model, same category); a verdict needs at least MIN tasks on each side.
export const compareHarness = (outs, profiles = {}, MIN = 8) => {
  const cell = () => ({ tasks: 0, pass: 0, rework: 0, nonCodeRework: 0, fail: 0, rounds: [], minutes: [] });
  const groups = {}, mixed = [];
  for (const o of outs) {
    const sequence = o.actual ?? [o.first];
    const harnesses = new Set(sequence.filter(Boolean).map((p) => harnessOf(p, profiles)));
    if (harnesses.size > 1 || sequence.some((p) => p && p.vendor !== 'codex')) {
      mixed.push({ task: `${o.project}/${o.name}`, sequence, result: o.result, cause: o.cause ?? null });
      continue;
    }
    const first = effectiveFirst(o), h = harnessOf(first, profiles);
    if (h !== 'trae' && h !== 'codex') continue;
    for (const key of [first.model, `${first.model} / ${o.category ?? '?'}`]) {
      const g = (groups[key] ??= { trae: cell(), codex: cell() })[h];
      g.tasks++; g[o.nonCodeRework ? 'nonCodeRework' : o.result]++;
      if (o.rounds != null) g.rounds.push(o.rounds); if (o.minutes != null) g.minutes.push(o.minutes);
    }
  }
  const mean = (xs) => (xs.length ? Math.round((xs.reduce((s, x) => s + x, 0) / xs.length) * 10) / 10 : null);
  const side = (c) => ({ tasks: c.tasks, nonCodeRework: c.nonCodeRework, firstPass: c.tasks ? `${c.pass}/${c.tasks} (${Math.round((100 * c.pass) / c.tasks)}%)` : '-', fail: c.fail, meanRounds: mean(c.rounds), meanMinutes: mean(c.minutes) });
  const rows = [];
  for (const [key, g] of Object.entries(groups)) {
    if (!g.trae.tasks || !g.codex.tasks) continue;
    const tn = g.trae.tasks - g.trae.nonCodeRework, cn = g.codex.tasks - g.codex.nonCodeRework;
    const p = fisherExact(g.trae.pass, tn - g.trae.pass, g.codex.pass, cn - g.codex.pass);
    const enough = tn >= MIN && cn >= MIN;
    const tr = g.trae.pass / tn, cr = g.codex.pass / cn;
    const verdict = !enough ? `too few tasks (need ${MIN} on each side)` : p < 0.05 ? (tr < cr ? 'TRAE significantly worse' : 'TRAE significantly better') : 'no significant difference';
    rows.push({ key, trae: side(g.trae), codex: side(g.codex), p: Math.round(p * 1000) / 1000, verdict });
  }
  const onlyTrae = Object.entries(groups).filter(([k, g]) => !k.includes(' / ') && g.trae.tasks && !g.codex.tasks).map(([k, g]) => `${k}: ${g.trae.tasks} on TRAE, none on Codex`);
  return { rows: rows.sort((x, y) => (x.key.includes(' / ') - y.key.includes(' / ')) || x.p - y.p), onlyTrae, mixed, min: MIN };
};
// Harness drift: TRAE's GPT-6.1-Sol prompt vs official Codex's (both CLIs cache the model catalog). 2026-11-08: 0.91 of
// lines equal, the differences in the plugins/apps section. A drop means TRAE's fork moved away from upstream Codex.
export const harnessDrift = (model = 'gpt-6.1-sol') => {
  const read = (f) => { try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return (j.models ?? j).find((m) => String(m.slug).toLowerCase() === model); } catch { return null; } };
  const t = read(path.join(os.homedir(), '.trae', 'cli', 'models_cache.json')), c = read(path.join(MAIN_PROFILE.home, 'models_cache.json'));
  const ti = t?.model_messages?.instructions_template, ci = c?.model_messages?.instructions_template;
  if (!ti || !ci) return { model, available: false };
  const A = ti.split('\n'), B = new Set(ci.split('\n')), Bl = ci.split('\n');
  const same = A.filter((l) => B.has(l)).length;
  const keys = ['tool_mode', 'shell_type', 'apply_patch_tool_type', 'multi_agent_version', 'supports_search_tool'];
  return { model, available: true, sharedLines: Math.round((1000 * same) / Math.max(A.length, Bl.length)) / 1000, traeLines: A.length, codexLines: Bl.length,
    toolConfigDiffers: keys.filter((k) => JSON.stringify(t[k] ?? null) !== JSON.stringify(c[k] ?? null)) };
};
export const outcomeOwns = (project, outcomeName, r, aliases = readProjectAliases()) => {
  if (['launch', 'unrouted', 'approval'].includes(r.kind)) return false;
  if (!aliases.same(r.project, project) || !r.name) return false;
  const o = aliases.bareTask(project, outcomeName), d = aliases.bareTask(project, r.name);
  return d === o || d.startsWith(`${o}-`);
};
// Automatic records are provisional; manual fields and explicit corrections take precedence.
export { OUTCOME_OVERRIDES, dedupeOutcomes } from './pipeline/outcomes.mjs';
export const readState = ({ fresh = false, profiles, registryError = null, readClaudeUsage = readClaude, recoveredHub } = {}) => {
  let data = readJson(CACHE, null);
  const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const windows = (v) => v == null || (Array.isArray(v) && v.every(object));
  const validCache = (d) => d && typeof d === 'object' && !Array.isArray(d) && Number.isFinite(d.checkedAt)
    && d.checkedAt <= Date.now() && windows(d.claude) && Array.isArray(d.codexAccounts)
    && d.codexAccounts.every((a) => a && typeof a === 'object' && typeof a.name === 'string'
      && windows(a.windows) && (a.models == null || (Array.isArray(a.models) && a.models.every((m) => typeof m === 'string'))))
    && (d.history == null || (object(d.history) && Object.values(d.history).every((h) => Array.isArray(h) && h.every(object))))
    && (d.errors == null || object(d.errors)) && (d.companyAccounts == null || (Array.isArray(d.companyAccounts)
      && d.companyAccounts.every((p) => object(p) && typeof p.name === 'string' && ['ttadk', 'trae'].includes(p.kind))));
  if (!validCache(data)) data = readJson(CACHE, null); // tolerate a legacy writer racing this read
  const cacheError = !validCache(data) && fs.existsSync(CACHE) ? 'quota cache unreadable or incomplete' : null;
  if (!validCache(data)) data = null;
  if (!profiles) try { profiles = readProfiles(); } catch (e) { profiles = {}; registryError = e.message; }
  const registered = registryError ? data?.companyAccounts ?? companyProfiles(Object.fromEntries((data?.codexAccounts ?? [])
    .filter((a) => a.kind === 'ttadk' || a.kind === 'trae').map((a) => [a.name, a]))) : companyProfiles(profiles);
  const profileOrder = new Map(Object.keys(profiles).map((name, index) => [name, index]));
  const ordered = rows => rows.sort((a, b) => (profileOrder.get(a.name) ?? Infinity) - (profileOrder.get(b.name) ?? Infinity));
  const at = Date.now();
  const reading = (cache, p) => cache?.codexAccounts.find(a => a.name === p.name && a.kind === p.kind);
  const seenAt = (cache, row) => row?.seenAt ?? cache?.checkedAt;
  const failure = (cache, p) => {
    const row = Object.hasOwn(cache?.companyLoginFailures ?? {}, p.name) && cache.companyLoginFailures[p.name];
    return row?.kind === p.kind && loginToolProblem(row.problem) && Number.isFinite(row.at) && row.at <= Date.now() ? row : null;
  };
  const recentFailure = p => {
    const check = failure(data, p);
    return check && at - check.at < TTL_MS;
  };
  const missingBefore = new Set(companyUnknown(data, registered).map(p => p.name));
  const due = registered.filter(p => !recentFailure(p) && (missingBefore.has(p.name)
    || at - seenAt(data, reading(data, p)) >= TTL_MS || failure(data, p)));
  const failed = data && (data.errors?.claude || data.errors?.codex);
  const hubRecovered = data && (data.codexAccounts ?? []).some(account => {
    // An answering hub cannot resolve a login probe failure, even when its retry is due.
    if (account.live || failure(data, account)) return false;
    if (recoveredHub?.(account, data.checkedAt)) return true;
    try { const supervisor = readHubState(os.homedir(), account.name);
      return supervisor?.mode === 'HEALTHY' && supervisor.t > data.checkedAt; } catch { return false; }
  });
  const full = fresh || hubRecovered || !data || registryError || at - data.checkedAt >= TTL_MS || (failed && at - data.checkedAt > 2 * 60000);
  if (full || due.length) {
    const prev = data;
    const companyNames = new Set(registered.map(p => p.name));
    const selected = full ? Object.entries(profiles).filter(([name, p]) =>
      fresh || !companyNames.has(name) || !recentFailure({ name, kind: p.kind })) : due.map(p => [p.name, profiles[p.name]]);
    const next = full
      ? { checkedAt: at, claude: null, codexAccounts: [], errors: {}, history: prev?.history ?? {}, companyAccounts: registered }
      : { ...prev, errors: { ...prev.errors }, companyAccounts: registered };
    if (full) {
      try { next.claude = readClaudeUsage(); } catch (e) { next.errors.claude = String(e.message).split('\n')[0]; }
    }
    let readings = [];
    try {
      if (registryError) throw Error(registryError);
      readings = readCodexAll(Object.fromEntries(selected), next.errors);
      // Retain the immediate retry for newly missing provider data, not a known status probe failure.
      const retry = readings.filter(a => a.stateUnknown && !a.companyLoginProblem && !missingBefore.has(a.name));
      if (retry.length) {
        const rechecked = readCodexAll(Object.fromEntries(retry.map(a => [a.name, profiles[a.name]])), next.errors);
        readings = readings.map(a => rechecked.find(r => r.name === a.name) ?? a);
      }
      readings = readings.map(a => a.error && !codexLoginExpired(a)
        && codexLoginExpired(prev?.codexAccounts.find(p => p.name === a.name))
        ? { ...a, ...expiredCodexQuota } : a);
    } catch (e) {
      next.errors.codex = String(e.message).split('\n')[0];
      if (full) next.codexAccounts = (prev?.codexAccounts ?? []).filter(a => !['ttadk', 'trae'].includes(a.kind))
        .map(a => ({ ...rollForward(a), live: false }));
    }
    if (registryError) next.errors.registry = registryError;
    if (cacheError) next.errors.cacheRead = cacheError;
    const capturedAt = Date.now();
    if (full) next.checkedAt = capturedAt;
    const merge = (base, observed) => {
      const replaced = new Set(observed.map(a => a.name));
      return [...base.filter(a => !replaced.has(a.name)), ...observed];
    };
    const retained = full && !registryError ? registered.filter(p => !readings.some(a => a.name === p.name))
      .flatMap(p => reading(prev, p) ?? []) : [];
    next.codexAccounts = merge(next.codexAccounts, [...retained, ...readings]);
    data = next;
    const push = (key, w) => {
      if (!w) return;
      const h = (data.history[key] ?? []).filter((x) => now - x.t < 48 * 3600000);
      h.push({ t: capturedAt, used: w.used, resetsAt: w.resetsAt });
      data.history[key] = h;
    };
    if (full) push('claude', weekly(data.claude));
    for (const a of readings) if (a.live) push(`codex:${a.name}`, weekly(a.windows));
    // Atomic rename prevents partial reads; a persistence/lock failure cannot invalidate the live readings.
    try {
      withLock(CACHE, () => {
        const file = readJson(CACHE, null);
        const latest = validCache(file) ? file : prev;
        const base = full ? next : latest ?? next;
        const companyLoginFailures = Object.create(null);
        const companyRows = [];
        for (const p of registered) {
          const current = reading(latest, p);
          const observed = readings.find(a => a.name === p.name && a.kind === p.kind);
          const priorProblem = failure(latest, p);
          const problem = loginToolProblem(observed?.companyLoginProblem);
          const isNew = observed && (!current || observed.seenAt >= seenAt(latest, current));
          // Keep a failed login observation separate from the shared account sample and its age.
          if (problem && isNew && observed.seenAt >= (priorProblem?.at ?? 0)) {
            companyLoginFailures[p.name] = { kind: p.kind, problem, at: observed.seenAt };
          } else if (priorProblem && (!isNew || problem || observed.seenAt < priorProblem.at)) {
            companyLoginFailures[p.name] = priorProblem;
          }
          const best = registryError ? unknownCompany(p.name, p, registryError)
            : observed && !problem && isNew ? observed : current;
          if (best) companyRows.push({ ...best, seenAt: best.seenAt ?? latest?.checkedAt ?? capturedAt });
        }
        const codexAccounts = ordered([...base.codexAccounts.filter(a => !['ttadk', 'trae'].includes(a.kind)), ...companyRows]);
        writeJson(CACHE, { ...base, codexAccounts, companyLoginFailures, companyAccounts: registered });
      });
    } catch (e) { data.errors.cacheWrite = String(e.message).split('\n')[0]; }
    // Append a compact snapshot for the nightly review: weekly usage, resets and cards per vendor/account.
    if (full && process.env.QUOTA_LOG !== '0') {
      const wk = (ws) => { const w = weekly(ws); return w ? { used: w.used, resetsAt: w.resetsAt } : null; };
      const snap = { t: capturedAt, captureStartedAt: now, ...companySnapshot(data.codexAccounts, capturedAt), claude: wk(data.claude), codex: (data.codexAccounts ?? []).filter((a) => a.live).map((a) => ({ name: a.name, ...wk(a.windows), cards: (a.resets?.credits ?? []).map((c) => ({ id: c.id, expiresAt: c.expiresAt })), cardCount: a.resets?.count ?? null })) };
      try { fs.appendFileSync(QUOTA_LOG, JSON.stringify(snap) + '\n'); } catch {}
    }
  }
  // A lane with no confirmed sample remains visible, but its cached failure only controls retry cadence.
  const absent = registered.filter(p => !reading(data, p)).map(p => {
    const problem = failure(data, p)?.problem;
    const row = unknownCompany(p.name, profiles[p.name] ?? p, data.errors?.codex ?? 'account reading missing');
    return problem ? { ...row, companyLoginProblem: problem, reason: loginToolProblemText(problem) } : row;
  });
  const errors = { ...data.errors };
  if (registryError) errors.registry = registryError; else delete errors.registry;
  return { ...data, codexAccounts: ordered([...data.codexAccounts, ...absent]), companyAccounts: registered, errors };
};

// ---- window math ----
// The weekly (longest) window sets deadlines, budgets and card math; a 5-hour window only throttles for a few hours.
export const weekly = (ws) => (ws ?? []).filter((w) => !w.scoped && w.windowMins).sort((a, b) => b.windowMins - a.windowMins)[0] ?? null;
const shortWin = (ws) => (ws ?? []).filter((w) => !w.scoped && w.windowMins && w.windowMins < 1440)[0] ?? null;
// Burn rate in %/hour: the recent rate (readings in this same window spanning ≥3 h of the last 24 h) when there is one,
// else the window's lifetime average with the first tenth floored, so a few percent right after a reset isn't a runaway.
const rateOf = (w, hist) => {
  const H = w.windowMins / 60, left = (w.resetsAt - now) / 3600000;
  const lifetime = w.used / Math.max(0.1 * H, H - left);
  const same = (hist ?? []).filter((x) => Math.abs((x.resetsAt ?? 0) - w.resetsAt) < 5 * 60000 && now - x.t <= 24 * 3600000 && x.used <= w.used);
  const old = same[0];
  if (old && now - old.t >= 3 * 3600000) return { rate: (w.used - old.used) / ((now - old.t) / 3600000), basis: 'recent' };
  return { rate: lifetime, basis: 'window' };
};
export const winState = (w, hist) => {
  if (!w) return null;
  const s = { label: w.label, used: w.used, windowH: w.windowMins / 60, resetsAt: w.resetsAt };
  if (!w.resetsAt) return { ...s, left: null, rate: null, projected: null, outIn: null, elapsed: null };
  const left = Math.max(0, (w.resetsAt - now) / 3600000);
  const { rate, basis } = rateOf(w, hist);
  return { ...s, left, rate, basis, elapsed: 1 - left / s.windowH, projected: Math.round(w.used + rate * left), outIn: rate > 0 ? (100 - w.used) / rate : Infinity };
};
export const hours = (h) => (h == null ? '?' : !Number.isFinite(h) ? 'never' : h < 24 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`);
export const fmt = (t) => (t ? new Date(t).toLocaleString('sv-SE').slice(5, 16) : '?');
export const fmtAgo = (t) => { const m = Math.round((now - t) / 60000); return m < 90 ? `${m}m ago` : m < 2880 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };

// ---- policy (user, 2026-11-03) ----
// Codex quota is use-it-or-lose-it: spend every account's week by its reset, front-loaded while it holds reset cards.
// Claude runs the orchestrators, so it never runs out before Codex: a reserve of its week stays for orchestration.
export const POLICY = {
  companyBalance: BALANCE,
  // Claude's budget moves with the clock (user, 2026-11-03), so a week about to reset isn't hoarded:
  // - reserve: what the orchestrators burn until the reset (orchPerDay × days left, at least reserveMin);
  // - end cap: never plan to finish the week above 100 − margin − uncertainty, where the projection's uncertainty
  //   shrinks to 0 at the reset (a full week ahead: 100 − 5 − 15 = 80%);
  // - spare line: spareGap below the end cap, also shrinking with time (a full week ahead: 60%).
  claudeOrchPerDay: Number(process.env.QUOTA_CLAUDE_ORCH_PER_DAY ?? 20 / 7), // % of Claude's week the orchestrators use per day
  claudeReserveMin: 2, claudeMargin: 5, claudeUncertainty: 15, claudeSpareGap: 20,
  redeemAt: 99, // a reset card is suggested only once an account's week is this spent
  launchHeadroom: PERSONAL_LAUNCH_HEADROOM, // % of a week to leave for a new launch; running turns are untouched
  deadlineTieH: PERSONAL_DEADLINE_TIE_H, // nearby weekly resets share priority; spend the less-used account first
  throttle5h: 95, // a 5-hour window this full pauses new work on that vendor/account until it resets
  overspend: 115, // projected % at reset above which a lone Codex account without cards is overspending
  fableAvoid: 70, // Fable's own window at or above this: no Fable
  ttadkSsoWarnH: 72, // user, 2026-11-13: three-day warning leaves at least two days for renewal
  // Sites a browser worker may reach without asking (host globs); route.mjs passes them as --browser-origins.
  browserOrigins: ['*.bytedance.net', '*.byted.org', '*.larkoffice.com', '*.feishu.cn', '*.tiktok-row.net', '*.byteintl.net', '*.bytedance.com'],
  expiringH: 24, expiringRoom: 25, // a Codex week resetting within a day with this much left
};

// Reset-card plan for one account. Redeeming at usage u with d hours of a T-hour week left gains about u + d/T − 1
// weeks: a full new week, minus the unused share forfeited, minus the delay to the next natural reset (the clock
// restarts). So redeem once the week is spent (gain ≈ d/T): the earlier in a cycle, the more it gains. A card that
// expires before the natural reset sets a deadline for spending the account.
const cardPlan = (s, resets, spent, providerGated) => {
  if (!s || s.left == null || !resets?.count) return null;
  const card = [...(resets.credits ?? [])].filter(c => !c.expiresAt || c.expiresAt > now)
    .sort((a,b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0] ?? null;
  const expH = card?.expiresAt ? (card.expiresAt - now) / 3600000 : null;
  const gainAt = (u) => u / 100 + s.left / s.windowH - 1;
  const txt = card ? `${card.id.slice(-8)}${expH != null ? `, expires in ${hours(expH)}` : ''}` : '(not listed)';
  const beforeReset = expH != null && expH < s.left;
  const p = { count: resets.count, card, txt, expH, redeem: false, urgent: false, lapse: false, gain: 0, deadlineH: null, breakEven: null, line: '',
    beforeResetCount: resets.credits.filter((c) => c.expiresAt && (c.expiresAt - now) / 3600000 < s.left).length };
  if (providerGated) return { ...p, redeem: spent && !!card, urgent: spent && !!card,
    line: spent ? `provider denied usage; soonest-expiring card ${txt}` : `card ${txt} held until provider denial` };
  if (beforeReset) p.breakEven = Math.max(0, Math.ceil(100 * (1 - (s.left - expH) / s.windowH)));
  if (spent) {
    p.gain = gainAt(100);
    p.redeem = p.gain >= 0.1 || (beforeReset && p.gain > 0);
    p.urgent = p.redeem && expH != null && expH < 24;
    p.line = p.redeem ? `week spent with ${hours(s.left)} to its reset: card ${txt} gains ~${Math.round(p.gain * 100)}% of a week`
      : `week spent but resets in ${hours(s.left)}: wait and keep the card (it would gain only ~${Math.round(p.gain * 100)}%)`;
  } else if (beforeReset && expH <= 1) {
    p.gain = gainAt(s.used);
    if (p.gain > 0.05) { p.redeem = p.urgent = true; p.line = `card ${txt} is about to expire; at ${s.used}% it still gains ~${Math.round(p.gain * 100)}% of a week`; }
    else { p.lapse = true; p.line = `let card ${txt} lapse: at ${s.used}% redeeming forfeits more than it gains (break-even ${p.breakEven}%)`; }
  } else if (beforeReset) {
    p.deadlineH = expH;
    p.line = `card ${txt}, before the week resets: spend this account to ${POLICY.redeemAt}% by then `
      + `(needs ${((100 - s.used) / expH * 24).toFixed(0)}%/day, running ${((s.rate ?? 0) * 24).toFixed(0)}%/day), then ask the user (card); below ${p.breakEven}% let it lapse`;
  } else p.line = `${resets.count} card${resets.count > 1 ? 's' : ''} (soonest ${txt}): front-load this account and ask the user (card) at ${POLICY.redeemAt}%`;
  if (p.beforeResetCount > 1) p.line += ` — ${p.beforeResetCount} cards expire before this week resets and each needs a spent week, so front-load hard`;
  return p;
};

// ---- the analysis every caller shares ----
export const analyze = (data) => {
  const P = POLICY, hist = data.history ?? {}, providers = readWorkerProviders();
  // Claude
  const cw = weekly(data.claude), cs = winState(cw, hist.claude), c5 = shortWin(data.claude);
  // With no reset time, assume a full window ahead (the most cautious budget).
  const leftShare = cs ? (cs.left == null ? 1 : Math.min(1, cs.left / cs.windowH)) : 1;
  const reserve = cs ? Math.max(P.claudeReserveMin, Math.round(P.claudeOrchPerDay * (cs.left ?? cs.windowH) / 24)) : null;
  const cap = Math.round(100 - P.claudeMargin - P.claudeUncertainty * leftShare);
  const spareLine = Math.round(cap - P.claudeSpareGap * leftShare);
  // room: what Claude workers may still spend now — keep the reserve for the orchestrators and stay under the end cap.
  const room = cs ? Math.max(0, Math.min(100 - P.claudeMargin - reserve, cap) - cs.used) : null;
  const claude = { readable: !!cw, week: cs, cap, spareLine, reserve, room, status: 'unknown', throttledUntil: null, avoidFable: false, expiring: false };
  if (cs) {
    const proj = cs.projected ?? cs.used;
    claude.status = room <= 0 || proj > cap ? 'over' : proj > spareLine ? 'near' : 'spare';
    if (c5 && c5.used >= P.throttle5h && c5.resetsAt) claude.throttledUntil = c5.resetsAt;
    claude.avoidFable = (data.claude ?? []).some((w) => w.scoped && /fable/i.test(w.label) && w.used >= P.fableAvoid);
    // A week resetting within a day with room left: what isn't spent is lost, so stronger settings are fine.
    claude.expiring = cs.left != null && cs.left < P.expiringH && room >= P.expiringRoom && proj < cap;
  }
  // Codex accounts
  // TTADK: preferred for Codex work whenever it is healthy (user, 2026-11-07).
  const tt = (data.codexAccounts ?? []).find((a) => a.kind === 'ttadk') ?? null;
  // No concurrency cap (user, 2026-11-07): a rate-limited run is retried once on TTADK, then re-routed without it.
  const ttadk = tt ? { name: tt.name, kind: 'ttadk', home: tt.home, healthy: !!tt.healthy, reason: tt.reason, quotaOut: tt.quotaOut ?? null, live: !!tt.live, active: tt.active ?? 0,
    models: tt.models ?? [], browser: !!tt.browser, chromePlugin: tt.chromePlugin ?? null, search: !!tt.search, searchLive: !!tt.searchLive, ssoLeftH: tt.ssoExpiresAt ? (tt.ssoExpiresAt - now) / 3600000 : null,
    usage: tt.usage ?? null, usageError: tt.usageError ?? null,
    burn: ttadkBurn(readQuotaHistory(QUOTA_LOG), tt, tt.seenAt ?? data.checkedAt) } : null;
  if (ttadk) ttadk.usable = ttadk.healthy;
  // TRAE CLI: the second company account, after TTADK and before personal quota (user, 2026-11-08).
  const tr = (data.codexAccounts ?? []).find((a) => a.kind === 'trae') ?? null;
  // Pauses are read live here (the quota cache is up to 10 minutes old): a paused model family's models are left out
  // of .models, so route.mjs moves to the next family; an account pause makes TRAE unusable.
  // A family whose hard pause has ended gets a recovery probe in the background (lib/trae-health.mjs); it stays out of
  // routing until the probe succeeds. TRAE_PROBE=0 turns this off (tests).
  const acctPause = tr?.home ? readPause(tr.home) : null;
  const planQuota = acctPause?.kind === 'plan-quota' ? { since: acctPause.since, lastProbeAt: acctPause.lastProbeAt ?? null,
    model: acctPause.model ?? null, exempt: planExemptModels(acctPause) } : null;
  const planModelCount = planQuota ? (tr.models ?? []).filter((m) => planAllowsModel(acctPause, m)).length : 0;
  if (tr?.home && (tr.healthy || planQuota) && providerAllowed(providers, 'trae') && process.env.TRAE_PROBE !== '0')
    for (const d of claimProbes(tr.home, Date.now(), Object.values(tr.modelIds ?? {}).length ? Object.values(tr.modelIds) : tr.models)) {
      try { spawn(process.execPath, [WORKER, '--account', tr.name, ...probeArgs(d)], { detached: true, stdio: 'ignore', cwd: os.homedir() }).unref(); } catch {}
  }
  const poolPauses = tr?.home ? readPoolPauses(tr.home) : {};
  // A model TRAE no longer resolves is out of .models on its own, its family-mates untouched (lib/trae-health.mjs).
  const modelPauses = tr?.home ? readModelPauses(tr.home) : {};
  const healthBlocked=acctPause&&acctPause.kind!=='plan-quota'&&(acctPause.status!=='UNKNOWN'||!acctPause.missing);
  const planBlocked=!!planQuota&&planModelCount===0;
  const blockedHealth=healthBlocked||planBlocked;
  const trae = tr ? { name: tr.name, kind: 'trae', home: tr.home, healthy: !!tr.healthy && !blockedHealth,
    healthState:acctPause?.status==='UNKNOWN'?'UNKNOWN':'KNOWN',reason:planQuota ? traePlanQuotaText(planQuota)
      : blockedHealth ? acctPause.status==='UNKNOWN'?acctPause.reason:`paused until ${new Date(acctPause.pausedUntil).toLocaleTimeString()} after worker failures (${acctPause.reason})` : tr.reason,
    live: !!tr.live, active: tr.active ?? 0, allModels: tr.models ?? [],
    models: (tr.models ?? []).filter((m) => (!planQuota || planAllowsModel(acctPause, m))
      && !poolPauses[poolOf(m)] && !modelPauses[String(m).toLowerCase()]), poolPauses, modelPauses,
    planQuota, quota: planQuota ? null : freshTraeQuota(tr.quota), quotaError: tr.quotaError ?? null,
    load: freshLoad(tr.load), queue: readQueueState(tr.home),
    modelIds: tr.modelIds ?? {}, browser: false, traeBrowser: traeBrowserReady(), chromePlugin: null, search: true, searchLive: true } : null;
  if (trae) trae.usable = trae.healthy && trae.models.length > 0;
  const personalAccounts = configuredPersonalAccounts();
  const rows = (data.codexAccounts ?? []).filter((a) => a.kind !== 'ttadk' && a.kind !== 'trae' && a.kind !== 'modelhub').map((account) => {
    const a = codexLoginExpired(account) ? { ...account, ...expiredCodexQuota } : account;
    const w = weekly(a.windows), s = winState(w, hist[`codex:${a.name}`]), w5 = shortWin(a.windows);
    const unconstrained = !!a.windows && !w; // read fine, but no limit window (or unlimited credits)
    const personal = personalAccounts.includes(a.name);
    const spent = personal ? a.allowed === false || !!activePersonalProviderDenial({
      shared: process.env.RULES_SHARED || SHARED, account: a.name, personalAccounts, observation: { ...a, seenAt: a.seenAt ?? data.checkedAt }, now }) : !unconstrained && !!s && (s.used >= P.redeemAt || (a.allowed === false && !(w5 && w5.used >= P.throttle5h)));
    const throttledUntil = !personal && w5 && w5.used >= P.throttle5h && w5.resetsAt && !spent ? w5.resetsAt : null;
    const cp = isNightMode(now) ? null : cardPlan(s, a.resets, spent, personal);
    const deadline = unconstrained ? Infinity : Math.min(s?.left ?? Infinity, cp?.deadlineH ?? Infinity);
    return { a, s, unconstrained, spent, throttledUntil, cp, deadline, known: unconstrained || !!s };
  });
  const usable = (r) => r.known && !r.spent && !r.throttledUntil;
  const personalPriority = activePersonalPriority(data.personalPriority, now, personalAccounts);
  const prioritySnapshot = { personalPriority, decisionAt: now, accounts: rows.map(r => {
    const at = r.a.seenAt ?? data.checkedAt;
    const fresh = Number.isFinite(at) && at <= now && now - at <= TTL_MS && !r.a.observationStale && r.a.usageLive !== false;
    return { id: r.a.name, kind: 'chatgpt', resets: r.a.resets, budget: { status: fresh ? 'KNOWN' : 'UNKNOWN',
      value: { weekly: weeklyProjection(r.a.windows, hist[`codex:${r.a.name}`], now) } } };
  }) };
  const priorityGuard = personalPriorityGuard(prioritySnapshot);
  // Stale readings still consume headroom and retain their quota deadline.
  let available = rows.filter(usable);
  const exclusive = personalPriority?.mode === 'exclusive';
  if (exclusive) available = priorityGuard ? [] : available.filter(r => windowIncludes(personalPriority, r.a.name, personalAccounts) && r.a.live === true);
  else if (personalPriority && !priorityGuard && available.some(r => windowIncludes(personalPriority, r.a.name, personalAccounts) && r.a.live === true))
    available = available.filter(r => windowIncludes(personalPriority, r.a.name, personalAccounts));
  // A reachable hub must be able to take the choice. Keep last-good readings
  // when every hub is down, as before, for the quota diagnostic.
  const reachable = available.filter(r => r.a.live);
  const launch = personalLaunchChoice((reachable.length ? reachable : available)
    .map(r => ({ id: r.a.name, used: r.s?.used ?? null,
      hoursLeft: (prioritySnapshot.accounts.find(a => a.id === r.a.name && a.budget.status === 'KNOWN')?.budget.value.weekly?.resetsAt - now) / 3600000, deadline: r.deadline, live: r.a.live,
      remaining: r.unconstrained ? Infinity : 100 - r.s.used, row: r })), P.launchHeadroom, P.deadlineTieH, personalAccounts);
  const open = launch.open.map(r => r.row);
  const pick = launch.pick?.row ?? null;
  // Several accounts that must all be spent within two days: rotate launches across them instead of piling onto one.
  // Each six-hour tie group contributes its least-used account to rotation.
  const expiring = launch.groups.map(group => group[0].row).filter(r => r.deadline <= 48);
  const rotate = launch.hasHeadroom && expiring.length >= 2 ? expiring : null;
  const cardRows = exclusive ? rows.filter(r => windowIncludes(personalPriority, r.a.name, personalAccounts)) : rows;
  const urgent = cardRows.filter((r) => r.cp?.urgent);
  const redeemable = cardRows.filter((r) => r.spent && r.cp?.redeem).sort((x, y) => y.cp.gain - x.cp.gain);
  const redeem = urgent[0] ?? (!pick ? redeemable[0] ?? null : null);
  const throttled = rows.filter((r) => r.throttledUntil).sort((x, y) => x.throttledUntil - y.throttledUntil);
  const cardsHeld = rows.reduce((n, r) => n + (r.a.resets?.count ?? 0), 0);
  const registeredCompany = data.companyAccounts ?? companyProfiles(Object.fromEntries((data.codexAccounts ?? []).map((a) => [a.name, a])));
  const codex = {
    ttadk, trae,
    companyAccounts: registeredCompany,
    companyUnknown: companyUnknown(data, registeredCompany), registryError: data.errors?.registry ?? null,
    readable: rows.some((r) => r.known), rows, pick, redeem, cardsHeld, throttled, rotate, open,
    launchWhy: launch.why,
    exclusiveWait: exclusive && !pick, prioritySnapshot,
    out: !pick && !redeem && rows.some((r) => r.known),
    // Out only because 5-hour windows are full: a pause of hours, not a spent week.
    throttledOnly: !pick && !redeem && throttled.length > 0 && rows.every((r) => !r.known || r.spent || r.throttledUntil),
    nextFree: !pick ? Math.min(...rows.map((r) => (r.throttledUntil ? (r.throttledUntil - now) / 3600000 : r.s?.left ?? Infinity))) : null,
    pickStale: !!pick && !pick.a.live,
  };
  const after = pick ?? redeem; // the account new Codex work lands on (after a redemption, if one is due)
  const ps = after?.s;
  codex.frontLoad = !!after?.cp && !after.cp.lapse;
  codex.underused = !!ps && ps.left != null && !after.unconstrained
    && (codex.frontLoad || ((ps.used + (ps.rate ?? 0) * after.deadline) < 100 && (after.cp?.deadlineH || ps.elapsed >= 0.1)));
  codex.overspending = !!ps && !codex.frontLoad && cardsHeld === 0 && open.length <= 1 && ps.projected != null && ps.projected > P.overspend;
  // Claude may never outlast-fail Codex: with Codex out it takes only what fits its room.
  const personalOff = !providerAllowed(providers, 'chatgpt');
  if (personalOff) Object.assign(codex, { off: true, pick: null, redeem: null, rotate: null, launchWhy: null, exclusiveWait: false,
    out: false, throttledOnly: false, underused: false, frontLoad: false, overspending: false });
  const stop = !providers?.allow.includes('claude') && !claude.readable && !codex.readable && !codex.ttadk?.healthy && !codex.trae?.healthy;
  return { claude, codex, stop, policy: P, workerProviders: providers };
};

// ---- the lean, as lines; every line is derived from analyze() ----
export const leanLines = (st, data) => {
  const { claude: C, workerProviders: providers } = st, out = [];
  // A lane that is off gets no hint: nothing may be started or spent there.
  const on = kind => providerAllowed(providers, kind);
  const X = !providers ? st.codex : { ...st.codex, ttadk: on('ttadk') ? st.codex.ttadk : null, trae: on('trae') ? st.codex.trae : null,
    rows: on('chatgpt') ? st.codex.rows : [], throttled: on('chatgpt') ? st.codex.throttled : [],
    companyUnknown: st.codex.companyUnknown.filter(a => on(a.kind)), registryError: on('chatgpt') ? st.codex.registryError : null };
  if (providers) out.push(switchLine(providers, now));
  if (X.launchWhy) out.push(X.launchWhy);
  const multi = X.rows.length > 1, who = (r) => `${r.a.name}${r.a.email ? ` (${r.a.email})` : ''}`;
  if (X.companyUnknown.length || X.registryError) out.push(`company account state unknown (${X.companyUnknown.map((a) => `${a.name}/${a.kind}`).join(', ') || X.registryError}): check quota.mjs --fresh; personal quota needs the user's OK`);
  if (st.stop) return [...out, 'stop: neither vendor\'s usage is readable — report the account uncertainty and route any other authorized runnable lane; check `claude -p /usage` and the Codex hubs, tell the user'];
  for (const r of X.rows) {
    if (r.a.staleHub) out.push(`account ${r.a.name}: its login changed but its hub still runs the old account — restart that hub once no thread runs on it`);
    if (!r.a.live && r.a.loggedIn === false) out.push(`account ${r.a.name}: not logged in — ask the user to run \`! CODEX_HOME=${r.a.home} codex login\`, then start its hub: codex-worker.mjs --account ${r.a.name} hub`);
    else if (r.a.hubBroken) out.push(`account ${r.a.name}: hub answers but can't start threads (${r.a.hubBroken.why}) — restart it ${r.a.hubBroken.fix}`);
    else if (!r.a.live) out.push(`account ${r.a.name}: hub unreachable${r.a.windows ? ` (using its reading from ${fmtAgo(r.a.seenAt)})` : ''} — probe codex-worker.mjs --account ${r.a.name} list --limit 1; only if unreachable, start with codex-worker.mjs --account ${r.a.name} hub; tell the global-rules owner`);
  }
  const T = X.ttadk, companyDevice=!!(X.ttadk||X.trae||X.companyUnknown.length);
  if(companyDevice)out.push('Company work follows the quality ladder across both accounts: prefer the same model on a free TRAE lane, then TTADK; expiring quota stays within that quality rung. Personal quota needs scoped approval; no extra reviews merely to spend quota.');
  if (T) {
    if (T.usable && ttadkExpiringUnused(T)) out.push(TTADK_EXPIRY_HINT);
    if (T.usable) {
      out.push(`TTADK handles the qualifying model when TRAE is congested/queued or lacks its capability; the ChatGPT accounts below take image generation${T.search ? '' : ' and web research (TTADK web search not set up: rerun ttadk-setup)'}, and work neither company account can take; ${T.active} TTADK turns running`);
      out.push('TTADK device: leave the ChatGPT and Claude quota for the user\'s other device (no TTADK there) — spend it only on work TTADK can\'t do; no effort raises or extra reviews just to use quota (route.mjs applies this)');
    }
    else if (T.quotaOut && X.trae?.usable) out.push(`TTADK paused — ${T.reason}: nothing to fix; its work goes to TRAE meanwhile (see below)`);
    else if (T.quotaOut) out.push(`TTADK paused — ${T.reason}: continue qualified work through the company routing ladder, including TRAE low-priority capacity when needed.`);
    else if (T.companyLoginProblem) out.push(`TTADK unavailable — ${T.reason}: report the tool problem to the rules owner; no user login action`);
    else if (X.trae?.usable) out.push(`TTADK unavailable — ${T.reason}: tell the user now so they can fix it; meanwhile its work goes to TRAE`);
    else out.push(`TTADK unavailable — ${T.reason}: tell the user now so they can fix it; route.mjs asks the user before its work goes to personal quota (--urgent only once the user said go on; high stakes ask too); never hold work without asking`);
    if (T.healthy && !T.live) out.push(`TTADK hub down — probe codex-worker.mjs --account ${T.name} list --limit 1; only if unreachable, start with codex-worker.mjs --account ${T.name} hub; tell the global-rules owner (codex exec runs don't need it)`);
    if (T.healthy && T.ssoLeftH != null && T.ssoLeftH <= POLICY.ttadkSsoWarnH) out.push(`TTADK SSO expires in ${hours(T.ssoLeftH)}: ask the user to run \`! ttadk auth login sso\` before it lapses`);
    // The dashboard's own daily number: warn before the gateway starts answering 403 (user, 2026-11-13).
    if (T.usable && T.usage?.utilization != null && T.usage.utilization >= 80)
      out.push(`TTADK daily quota ${Math.round(T.usage.utilization)}% used: TRAE takes over when it runs out`);
  }
  const TR = X.trae;
  if (TR) {
    if (TR.usable && !T?.usable) out.push(`TRAE available: with TTADK ${T ? 'out' : 'absent'}, work TTADK would take runs on TRAE CLI (account ${TR.name}, Sol and eligible alternatives; route.mjs applies daily-quota and model-fit rules, with Seed-Evolving for image-read) before personal quota; web browser work is available only with the Playwright Extension token, while desktop apps and image generation stay off TRAE`);
    else if (TR.usable) out.push(`TRAE CLI (account ${TR.name}) shares eligible work with TTADK under the quality-first, free-lane and congestion rules, and remains its fallback before personal quota`);
    else out.push(`TRAE CLI unavailable — ${TR.reason}${TR.companyLoginProblem ? ': report the tool problem to the rules owner; no user login action' : ''}`);
    for (const [pool, r] of Object.entries(TR.poolPauses ?? {})) out.push(`TRAE ${pool} models ${r.pausedUntil > Date.now() ? `paused until ${fmt(r.pausedUntil)}, then probed` : 'being probed for recovery'} (${String(r.reason).slice(0, 120)}): route.mjs uses the next model family meanwhile`);
    // A model TRAE no longer resolves stays out for 6 h; its family-mates keep routing (2026-11-13: TRAE dropped Gemini).
    for (const [model, r] of Object.entries(TR.modelPauses ?? {})) out.push(r.kind === 'model-access'
      ? `TRAE model ${model} demoted (provider access denied); recovery probe ${r.pausedUntil > Date.now() ? `due ${fmt(r.pausedUntil)}` : 'due or in progress'}`
      : `TRAE model ${model} unavailable since ${fmt(r.t)} (${String(r.reason).slice(0, 120)}); routing skips it`);
    // Daily depletion queues only this model; route.mjs can substitute an eligible model on new dispatches.
    for (const [model, q] of Object.entries(TR.quota?.daily ?? {})) if (q?.depleted)
      out.push(`TRAE ${model}'s daily high-priority quota is used up${q.resetsAt ? ` until ${fmt(q.resetsAt)}` : ''}: its requests use low priority; depletion alone does not prove a queue, and fresh ready/progress telemetry can show immediate capacity`);
    if (TR.healthy && !TR.live) out.push(`TRAE hub down — probe codex-worker.mjs --account ${TR.name} list --limit 1; only if unreachable, start with codex-worker.mjs --account ${TR.name} hub; tell the global-rules owner (traecli exec runs don't need it)`);
  }
  if (X.redeem) out.push(`Reset card due on ${X.redeem.a.name}. Ask the user (card) before redeeming; if unanswered, do not redeem.`);
  if (X.rotate) out.push(`${companyDevice ? 'approved ChatGPT-account work' : 'new Codex work'} → rotate across ${X.rotate.map((r) => r.a.name).join(', ')} (each must be spent within ${hours(Math.max(...X.rotate.map((r) => r.deadline)))}); route.mjs alternates per launch`);
  else if (X.pick && multi) out.push(`${companyDevice ? 'approved ChatGPT-account work (images, company capability fallback)' : 'new Codex work'} → account ${who(X.pick)} (week ${X.pick.s?.used ?? '-'}%, quota deadline in ${hours(X.pick.deadline)})${X.pickStale ? ' — from a stale reading' : ''}`);
  if (X.off) { /* Personal ChatGPT is off. */ }
  else if (X.exclusiveWait) out.push('New personal Codex work waits for personal capacity; qualified company lanes remain available through route.mjs.');
  else if (X.out && (companyDevice || T?.usable || TR?.usable)) out.push('Personal ChatGPT accounts are out; qualified company work continues through route.mjs on TTADK/TRAE.');
  else if (X.out && X.throttledOnly) out.push(`codex paused: 5h windows full, free in ${hours(X.nextFree)} — Claude takes it only while it has spare; otherwise request a capacity decision`);
  else if (X.out) out.push(`codex out on every account (next free in ${hours(X.nextFree)}): tell the user; ${C.status === 'over' || C.status === 'unknown'
    ? 'Claude takes only Claude-only work that can\'t wait; ask for a runnable personal option or a recorded capacity decision'
    : `Claude takes what matters, within ${C.room}% of room (keeping ${C.reserve}% for the orchestrators); ask for a runnable personal option or a recorded capacity decision`}`);
  else if (!X.readable) out.push('personal Codex usage unreadable: route any qualified company lane; report account uncertainty and probe the hubs, never assume usable personal capacity.');
  else out.push('codex first: everything either vendor can do runs on Codex');
  const cw = C.week;
  if (providers) {
    if (!on('claude')) { /* Claude workers are off. */ }
    else if (C.status === 'unknown') out.push('claude usage unreadable: launch Claude workers anyway; check `claude -p /usage`');
    else if (C.room <= 0) out.push(`claude quota is short (week ${cw.used}%, ${C.reserve}% kept for the orchestrators until the reset in ${hours(cw.left)}): route.mjs asks the user; no other provider takes the work`);
    else out.push(`claude takes all worker tasks: ${C.room}% of the week left for workers (used ${cw.used}%, projected ${cw.projected ?? '?'}%, ${C.reserve}% kept for the orchestrators)`);
  }
  else if (C.status === 'unknown') out.push('claude usage unreadable: no new Claude workers except Claude-only work; check `claude -p /usage`');
  else if (C.status === 'over') out.push(`claude over budget (week ${cw.used}%, projected ${cw.projected ?? '?'}% vs ${C.cap}% now, ${C.reserve}% kept for the orchestrators until the reset in ${hours(cw.left)}): no new Claude workers except Claude-only work that can't wait; Claude-strength work goes to Codex; keep the orchestrator lean`);
  else if (C.status === 'near') out.push(`claude near budget (projected ${cw.projected ?? cw.used}%, spare line ${C.spareLine}%, cap ${C.cap}%): Claude-only work, design and high-stakes calls; everything else on Codex`);
  else out.push(companyDevice ? `claude has spare (projected ${cw.projected ?? cw.used}% ≤ ${C.spareLine}%), but on this company device it takes work neither company account can do, after scoped personal approval` : `claude has spare (projected ${cw.projected ?? cw.used}% ≤ ${C.spareLine}%): normal Claude work still needs a scoped personal-quota approval; claude-tools retains standing permission`);
  if (C.throttledUntil) out.push(`claude 5h window full: no new Claude workers until ${fmt(C.throttledUntil)}`);
  for (const r of X.throttled) out.push(`codex ${r.a.name} 5h window full until ${fmt(r.throttledUntil)}`);
  if (X.underused && !companyDevice) out.push(X.frontLoad ? 'codex front-load (reset cards in hand): raise effort on Codex work one notch, pull queued work forward'
    : 'codex underused: raise effort on Codex work one notch, pull queued work forward');
  if (X.overspending) out.push('personal ChatGPT overspending: lower effort one notch where an automatic check catches misses; save Sol xhigh and Astra for what matters');
  for (const r of X.rows) if (r.cp && r.cp !== X.redeem?.cp && (r.cp.deadlineH || r.cp.lapse || (r.spent && !r.cp.redeem)))
    out.push(`${multi ? `${r.a.name}: ` : ''}${r.cp.line}`);
  if (C.avoidFable) out.push('Fable window nearly used: no Fable');
  if (C.expiring && !companyDevice && !providers) out.push(`claude week resets in ${hours(cw.left)} with ${C.room}% spendable beyond the ${C.reserve}% reserve: stronger settings are fine on Claude`);
  for (const r of X.rows) if (!companyDevice && r.s?.left != null && r.s.left < POLICY.expiringH && 100 - r.s.used >= POLICY.expiringRoom && !r.spent)
    out.push(`codex ${r.a.name} week resets in ${hours(r.s.left)} with ${100 - r.s.used}% left: put Codex work there now, at stronger settings`);
  return out;
};
