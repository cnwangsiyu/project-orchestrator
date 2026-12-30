// Shared base of the route-*-scenarios.mjs suites that test route.mjs + lib/state.mjs against synthetic quota states.
// Each case fixes the quota state and the route flags and states the decision the policy must produce. When a policy
// change is intended, update the expectations in the suite in the same commit and say why in the commit message.
// Each suite has its own process, scratch directory and account rotation, so the suites can run side by side.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeFixture } from './route-fixture.mjs';
import { fixtureClock } from '../fixtures/fixture-clock.mjs';

const timeline = fixtureClock();
timeline.install();
export const clock = timeline.args;
export const ROUTE = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..', 'route.mjs');
export const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'route-test-'));
// Legacy route expectations predate the standing personal-fallback policy; personal-fallback-scenarios covers it.
if (!process.env.PERSONAL_FALLBACK_FILE) { process.env.PERSONAL_FALLBACK_FILE = path.join(tmp, 'personal-fallback-off.json'); fs.writeFileSync(process.env.PERSONAL_FALLBACK_FILE, '{"enabled":false}'); }
const absentPlaywrightToken = path.join(tmp, 'no-playwright-extension-token');
export const now = Date.now(), h = 3600000;
const W = 10080;
export const wk = (used, leftH, label = 'week') => ({ label, used, resetsAt: now + leftH * h, windowMins: W, scoped: false });
export const cl = (used, leftH, fable = 0) => [wk(used, leftH, 'week (all models)'), { ...wk(fable, leftH, 'week (Fable)'), scoped: true }];
export const acc = (name, used, leftH, cards = [], extra = {}) => ({ name, live: true, email: `${name}@example.com`, home: path.join(tmp, name), plan: 'prolite', seenAt: now,
  windows: [wk(used, leftH)], resets: { count: cards.length, credits: cards.map((e, i) => ({ id: `RateLimitResetCredit_${name}card${i}`, expiresAt: now + e * h })) }, ...extra });
export const tt = (extra = {}) => ({ name: 'ttadk', kind: 'ttadk', home: path.join(tmp, 'ttadk'), hub: 'ws://127.0.0.1:47399', healthy: true, reason: null, live: true, active: 2,
  models: ['gpt-6.1-sol', 'gpt-5.6-terra', 'gpt-5.5'], browser: true, desktop:true, chromePlugin: '/tmp/chrome-plugin', ssoExpiresAt: now + 240 * h, windows: [], resets: null, ...extra });
// TRAE CLI (second company account, 2026-11-08): no windows, no browser, its own model ids.
export const tr = (extra = {}) => ({ name: 'trae', kind: 'trae', home: path.join(tmp, 'trae'), hub: 'ws://127.0.0.1:47398', healthy: true, reason: null, live: true, active: 0,
  models: ['gpt-6.1-sol', 'gpt-6-astra', 'gemini-3.1-pro-preview'], modelIds: { 'gpt-6.1-sol': 'GPT-6.1-Sol', 'gpt-6-astra': 'GPT-6-Astra', 'gemini-3.1-pro-preview': 'Gemini-3.1-Pro-Preview' },
  search: true, searchLive: true, browser: false, windows: [], resets: null, ...extra,
  ...(extra.quota ? { quota: { sampledAt: now, ...extra.quota } } : {}) });
const five = (used, leftH) => ({ label: '5h', used, resetsAt: now + leftH * h, windowMins: 300, scoped: false });

// Legacy multi-account, rotation and capability fixtures use a synthetic peer, not real b.
export const S = {
  fresh: { claude: cl(2, 166), codex: [acc('main', 2, 166, [76, 650])] },
  quiet: { claude: cl(30, 80), codex: [acc('main', 55, 80)] }, // on pace everywhere, no cards
  claudeOver: { claude: cl(60, 72), codex: [acc('main', 30, 72)] },
  claudeNearReset: { claude: cl(85, 2), codex: [acc('main', 50, 80)] }, // 85% with 2h left and a slow burn: spare
  codexOut: { claude: cl(30, 48), codex: [acc('main', 99, 48, [], { allowed:false })] },
  codexOutClaudeOver: { claude: cl(85, 48), codex: [acc('main', 99, 48, [], { allowed:false })] },
  twoAccounts: { claude: cl(10, 120), codex: [acc('main', 99, 120, [400]), acc('fixture-b', 40, 20)] },
  bothSpent: { claude: cl(10, 120), codex: [acc('main', 99, 120, [400], { allowed:false }), acc('b', 99, 20, [], { allowed:false })] },
  expiringCard: { claude: cl(10, 120), codex: [acc('main', 60, 120, [0.5])] },
  cardDeadline: { claude: cl(10, 120), codex: [acc('main', 40, 120, [30]), acc('fixture-b', 10, 20)] },
  claude5h: { claude: [...cl(10, 120), { ...five(97, 3), label: 'session' }], codex: [acc('main', 20, 120)] },
  codex5h: { claude: cl(70, 120), codex: [{ ...acc('main', 40, 120), allowed:false, windows: [wk(40, 120), five(99, 2)] }] },
  stale: { claude: cl(10, 120), codex: [{ ...acc('main', 20, 120), live: false, seenAt: now - 5 * h, error: 'hub down' }, acc('fixture-b', 50, 100)] },
  unreadable: { claude: null, codex: [] },
  // TTADK (company gateway) account: no rate-limit windows; healthy = ttadk CLI + SSO + gpt-6.1-sol listed.
  ttFresh: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt()] },
  // VAK W1176/W1179: a fresh dashboard at 99.7% (1.7M left) counts as used up; a stale reading does not.
  ttDashOut: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ usage: { used: 498.28e6, limit: 500e6, remaining: 1.72e6, utilization: 99.66, resetsAt: now + 10 * h }, usageSeenAt: now })] },
  ttDashStale: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ usage: { used: 498.28e6, limit: 500e6, remaining: 1.72e6, utilization: 99.66, resetsAt: now + 10 * h }, usageSeenAt: now - 2 * h })] },
  ttDashRoom: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ usage: { used: 400e6, limit: 500e6, remaining: 100e6, utilization: 80, resetsAt: now + 10 * h }, usageSeenAt: now })] },
  ttNoBrowser: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ browser: false })] },
  ttUnhealthy: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ healthy: false, reason: 'TTADK SSO not logged in or expired' })] },
  // TTADK's daily token quota used up (2026-11-08): personal-quota pick, gated on the user's OK (go on or wait).
  ttQuotaOut: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ healthy: false, reason: 'its daily token quota is used up', quotaOut: { kind: 'daily', resetsAt: now + 10 * h } })] },
  // TTADK first, then TRAE CLI, then personal quota (user, 2026-11-08).
  ttAndTrae: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(), tr()] },
  ttOutTrae: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ healthy: false, reason: 'its daily token quota is used up', quotaOut: { kind: 'daily', resetsAt: now + 10 * h } }), tr()] },
  ttOutTraeDown: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ healthy: false, reason: 'its daily token quota is used up', quotaOut: { kind: 'daily', resetsAt: now + 10 * h } }), tr({ healthy: false, reason: 'TRAE CLI not logged in' })] },
  traeOnly: { claude: cl(10, 120), codex: [acc('main', 20, 120), tr()] },
  // Browser work on Codex without a company account (2026-11-10: the MacBook sent it all to Claude).
  macBrowser: { claude: cl(10, 120), codex: [acc('main', 20, 120, [], { browser: true, desktop:true, chromePlugin: '/tmp/chrome-main' })] },
  traeBrowserB: { claude: cl(10, 120), codex: [acc('main', 20, 120), acc('fixture-b', 30, 100, [], { browser: true,desktop:true }), tr()] },
  ttChatOut: { claude: cl(10, 48), codex: [acc('main', 99, 48, [], { allowed:false }), tt()] },
  // From the 2026-11-07 review: a hub never read; a spent account with a card next to TTADK; an excluded pick next to
  // a spent account with an urgent card; two accounts that must both be spent soon.
  unreadHub: { claude: cl(10, 120), codex: [{ name: 'main', live: false, email: 'm@example.com', home: path.join(tmp, 'main'), seenAt: null, windows: null, resets: null }] },
  ttCard: { claude: cl(10, 120), codex: [acc('main', 99, 100, [400], { allowed:false }), tt()] },
  ttClaudeOver: { claude: cl(93, 30), codex: [acc('main', 20, 120), tt()] },
  ttKimi: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ models: ['gpt-6.1-sol', 'gpt-5.6-terra', 'kimi-k3'] })] },
  // TTADK with its web search hub + proxy set up (ttadk-setup).
  ttSearch: { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ search: true, searchLive: true })] },
  pickExcluded: { claude: cl(10, 120), codex: [acc('main', 50, 100), acc('fixture-b', 99, 100, [10])] },
};
// These dispatch fixtures represent available TRAE capacity, not a missing quota observation.
for (const name of ['ttOutTrae', 'ttAndTrae', 'traeOnly', 'traeBrowserB']) {
  S[name].codex.find(a => a.kind === 'trae').quota = { sampledAt: now, daily: Object.fromEntries(
    ['gpt-6.1-sol', 'gpt-6-astra'].map(model => [model, { used: 15, limit: 80, resetsAt: now + h }])) };
}
export const CODE = ['implement', 'implement-hard', 'debug', 'science'];
export const run = (sc, args0, overrides = {}) => {
  // Code categories need --impact; default it to service unless the case says otherwise ('__noimpact' tests the error).
  let args = args0.filter((a) => a !== '__noimpact');
  if (CODE.includes(args[0]) && !args.includes('--impact') && !args0.includes('__noimpact')) args = [...args, '--impact', 'service'];
  const cache = path.join(tmp, 'q.json');
  fs.writeFileSync(cache, JSON.stringify({ checkedAt: now, claude: S[sc].claude, codexAccounts: S[sc].codex, errors: {}, history: S[sc].history ?? {} }));
  const category=args.find(v=>['review','review-high','second-opinion'].includes(v));
  if (category) args.push('--review-scope', 'fixture-feature');
  if(!args.includes('--review-class')) {
    const cls=args.includes('release')?'A':category&&!args.includes('--defensive')&&(args.includes('--security')||args.includes('--adversarial'))?'D':category==='review-high'?'B':null;
    if(cls)args.push('--review-class',cls,'--review-reason','synthetic classified review basis');
    else if (category) args.push('--user-requested-review', 'fixture:user-review');
  }
  const env = { ...process.env, RULES_SHARED: tmp, QUOTA_CACHE: cache, CODEX_ACCOUNTS: path.join(tmp, 'none.json'), ROUTE_LOG: '0', ROUTE_NOW: String(now), ROUTE_LOG_FILE: path.join(tmp, 'empty-route-history.jsonl'), QUOTA_LOG: '0', TRAE_PROBE: '0', ROUTE_RR: path.join(tmp, 'rr.txt'), QUOTA_LOG_FILE: path.join(tmp, 'empty-company-history'), PLAYWRIGHT_EXTENSION_TOKEN_FILE: absentPlaywrightToken, ...overrides };
  return routeFixture(ROUTE,[...args,'--artifact-ref','fixture-artifact','--json'],{env:timeline.env(env),dir:tmp,approve:overrides.TEST_APPROVE===true||args0.includes('--user-ok')});
};
export const expectationChanges = [];
export function finish(fail) {
  fs.rmSync(tmp, { recursive: true, force: true });
  // Reports are opt-in so fixture runs do not overwrite another task's temporary report.
  if (process.env.ROUTE_EXPECTATION_REPORT) fs.writeFileSync(process.env.ROUTE_EXPECTATION_REPORT, JSON.stringify(expectationChanges, null, 2));
  console.log(fail ? `\n${fail} failing` : '\nall pass');
  process.exit(fail ? 1 : 0);
}
