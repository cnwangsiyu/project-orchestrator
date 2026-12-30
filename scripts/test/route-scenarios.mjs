#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Regression tests for route.mjs: the case table, exclusions, priority window, sandboxes, gates and outcomes. The shared cases and rules are in helpers/route-scenarios-base.mjs. Run after any routing change:
//   node scripts/test/run-all.mjs --on devbox --files route-scenarios.mjs,route-models-scenarios.mjs,route-quota-scenarios.mjs,route-guards-scenarios.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { routeFixture, parseRouteJSON } from './helpers/route-fixture.mjs';
import { loadDigest } from '../lib/global-rules.mjs';
import { clock, ROUTE, tmp, now, h, wk, cl, acc, tt, tr, S, CODE, run, expectationChanges, finish } from './helpers/route-scenarios-base.mjs';

let fail = 0;
// [scenario, route args, expectation]; expectation: 'DEFER' or "vendor model effort [@account]"
const CASES = [
  ['fresh', ['implement', '--auto-check'], 'codex gpt-6.1-sol high @main'], // −1 auto-check, +1 front-load
  ['fresh', ['docs'], 'codex gpt-6.1-sol high @main'],
  ['fresh', ['computer-use'], 'claude sonnet medium'],
  ['fresh', ['ui-browser'], 'claude sonnet high'],
  ['fresh', ['image-gen'], 'codex gpt-6-luna low @main'],
  ['fresh', ['image-gen', '--failures', '1'], 'codex gpt-6.1-sol medium @main'],
  ['fresh', ['lookup'], 'codex gpt-6-luna low @main'],
  ['fresh', ['debug', '--failures', '3'], 'claude fable high'],
  ['fresh', ['second-opinion', '--against', 'codex'], 'claude opus high'],
  ['fresh', ['second-opinion', '--against', 'claude'], 'codex gpt-6.1-sol xhigh @main'],
  ['quiet', ['implement'], 'codex gpt-6.1-sol high @main'],
  ['quiet', ['implement', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @main'],
  ['quiet', ['design'], 'codex gpt-6.1-sol xhigh @main'],
  ['claudeOver', ['docs'], 'codex gpt-6.1-sol high @main'],
  ['claudeOver', ['design'], 'codex gpt-6.1-sol xhigh @main'],
  ['claudeOver', ['computer-use'], 'claude sonnet medium'],
  ['claudeOver', ['lookup', '--failures', '1'], 'codex gpt-6.1-sol medium @main'], // the Codex step (cheap rows get no quota notch)
  ['quiet', ['lookup', '--failures', '2'], 'claude sonnet medium'],
  ['claudeOver', ['debug', '--failures', '1'], 'codex gpt-6.1-sol max @main'],
  ['claudeOver', ['debug', '--failures', '2'], 'codex gpt-6-astra xhigh @main'],
  ['claudeNearReset', ['docs'], 'codex gpt-6.1-sol high @main'], // spare near the reset (only 8% room: no expiring notch)
  ['codexOut', ['implement'], 'claude sonnet medium'],
  // Never held silently (user, 2026-11-09): these used to DEFER; now a pick behind the user's OK (checked below).
  ['codexOut', ['lookup', '--stakes', 'low'], 'claude haiku low'],
  ['codexOutClaudeOver', ['implement'], 'claude opus high'],
  ['codexOutClaudeOver', ['image-gen'], 'DEFER'],
  ['twoAccounts', ['implement'], 'codex gpt-6.1-sol xhigh @fixture-b'],
  ['bothSpent', ['implement'], 'codex gpt-6.1-sol xhigh @main'], // after redeeming main's card
  ['bothSpent', ['implement', '--no-redeem'], 'claude sonnet medium'],
  ['expiringCard', ['review'], 'codex gpt-6.1-sol xhigh @main'],
  ['claude5h', ['computer-use'], 'DEFER'],
  ['codex5h', ['image-gen'], 'DEFER'],
  ['codex5h', ['implement'], 'claude opus high'],
  ['stale', ['analysis'], 'codex gpt-6.1-sol medium @fixture-b'],
  ['unreadable', ['implement'], 'DEFER'],
  // A retry a quota notch made identical to the failed attempt is flagged, not passed off as an escalation (nightly
  // review 2026-11-04: video-agent W228c, implement --failures 2, ran the same Sol xhigh as every first pick).
  ['claudeOver', ['implement', '--failures', '1'], 'codex gpt-6.1-sol xhigh @main', 'not stronger'],
  ['claudeOver', ['implement', '--failures', '2'], 'codex gpt-6.1-sol xhigh @main', 'not stronger'],
  ['quiet', ['implement', '--failures', '1'], 'codex gpt-6.1-sol xhigh @main', '!not stronger'],
  // Review policy by impact (user, 2026-11-04).
  ['quiet', ['implement', '--impact', 'release'], 'codex gpt-6.1-sol high @main', 'route.mjs review-high --review-class A'],
  ['quiet', ['implement', '--impact', 'release', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @main', 'route.mjs review-high'],
  ['quiet', ['implement', '--impact', 'service'], 'codex gpt-6.1-sol high @main', 'no review'],
  ['quiet', ['implement', '--impact', 'service', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @main', 'no review'],
  ['quiet', ['debug', '--impact', 'throwaway', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @main', 'no review'],
  ['quiet', ['docs'], 'codex gpt-6.1-sol medium @main', '!review'],
  // TTADK preferred when healthy (user, 2026-11-07); no quota notches on it; fallback via --exclude-account or ill health.
  ['ttFresh', ['implement'], 'codex gpt-6.1-sol high @ttadk', 'retry it once'],
  ['ttDashOut', ['implement'], 'codex gpt-6.1-sol high @main'],
  ['ttDashStale', ['implement'], 'codex gpt-6.1-sol high @ttadk'],
  ['ttDashRoom', ['implement'], 'codex gpt-6.1-sol high @ttadk'],
  ['ttFresh', ['lookup'], 'codex gpt-5.6-terra medium @ttadk'], // light row: TTADK's light list starts at 5.6-Terra
  // Everything TTADK Sol can handle goes there first (user, 2026-11-07), Claude-strength rows included.
  ['ttFresh', ['docs'], 'codex gpt-6.1-sol high @ttadk'], // judgment rows start at high on TTADK (free)
  ['ttFresh', ['design'], 'codex gpt-6.1-sol xhigh @ttadk'], // the higher of Opus high and its Sol alternative (xhigh)
  ['ttFresh', ['review-high'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['implement', '--failures', '1'], 'codex gpt-6.1-sol xhigh @ttadk'],
  // TTADK's quota is daily (user, 2026-11-09): throwaway code work starts at Sol high on the company accounts, climbs on
  // failure; release/service work and personal-quota picks are unchanged.
  ['ttFresh', ['implement-hard', '--impact', 'throwaway'], 'codex gpt-6.1-sol high @ttadk'],
  ['ttFresh', ['implement-hard', '--impact', 'throwaway', '--failures', '1'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['implement-hard', '--impact', 'throwaway', '--failures', '2'], 'codex gpt-6.1-sol max @ttadk'],
  ['ttFresh', ['debug', '--impact', 'throwaway', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['implement', '--impact', 'throwaway'], 'codex gpt-6.1-sol high @ttadk'],
  ['ttFresh', ['implement-hard', '--impact', 'release'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttOutTrae', ['debug', '--impact', 'throwaway'], 'codex gpt-6-astra high @trae'],
  ['quiet', ['debug', '--impact', 'throwaway'], 'codex gpt-6.1-sol xhigh @main'],
  // Not TTADK-capable: images, Claude-only rows, a second opinion on Codex's work.
  ['ttFresh', ['image-gen'], 'codex gpt-6-luna low @main'],
  // Image generation never lands on TTADK, its Sol fallback step included (no image tool on the gateway).
  ['ttFresh', ['image-gen', '--failures', '1'], 'codex gpt-6.1-sol medium @main'],
  ['ttChatOut', ['image-gen', '--failures', '1'], 'DEFER'],
  // Rows starting at xhigh have no Sol notch short of max: they follow their own vendor-alternating ladder.
  ['ttFresh', ['implement-hard', '--impact', 'service'], 'codex gpt-6.1-sol xhigh @ttadk'],
  // Free Sol max (no OK on TTADK) before personal Claude.
  ['ttFresh', ['implement-hard', '--impact', 'service', '--failures', '1'], 'codex gpt-6.1-sol max @ttadk'],
  ['ttFresh', ['implement-hard', '--impact', 'service', '--failures', '2'], 'claude opus xhigh'],
  // Desktop apps go to TTADK when browser-setup is done (it enables computer use); Claude-only tools stay on Claude.
  ['ttFresh', ['computer-use', '--apps', 'com.apple.calculator'], 'codex gpt-6.1-sol medium @ttadk', 'Computer Use via node_repl'],
  ['ttFresh', ['computer-use'], 'codex gpt-6.1-sol medium @ttadk', 'pass them to route.mjs with --apps'],
  ['ttNoBrowser', ['computer-use'], 'claude sonnet medium', 'no desktop computer-use tool'],
  ['ttFresh', ['claude-tools'], 'claude sonnet medium'],
  ['fresh', ['claude-tools'], 'claude sonnet medium'],
  ['ttFresh', ['second-opinion', '--against', 'codex'], 'claude opus high'],
  // A TTADK device leaves ChatGPT/Claude quota for the user's other device: no underused effort raise (user, 2026-11-07).
  ['ttFresh', ['implement', '--exclude-account', 'ttadk'], 'codex gpt-6.1-sol high @main'],
  // TTADK down for a fixable reason: normal work waits (tell the user); high stakes or --urgent run on personal quota.
  ['ttUnhealthy', ['implement'], 'codex gpt-6.1-sol high @main'],
  ['ttUnhealthy', ['implement', '--urgent'], 'codex gpt-6.1-sol high @main'],
  ['ttUnhealthy', ['implement', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @main'],
  ['ttUnhealthy', ['image-gen'], 'codex gpt-6-luna low @main'],
  ['ttUnhealthy', ['computer-use'], 'claude sonnet medium'],
  ['ttQuotaOut', ['implement'], 'codex gpt-6.1-sol high @main'],
  ['ttQuotaOut', ['analysis'], 'codex gpt-6.1-sol medium @main'],
  ['ttQuotaOut', ['implement', '--urgent'], 'codex gpt-6.1-sol high @main'],
  ['ttQuotaOut', ['implement', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @main'],
  ['ttQuotaOut', ['image-gen'], 'codex gpt-6-luna low @main'],
  ['ttAndTrae', ['analysis'], 'codex gpt-6.1-sol high @trae'],
  ['ttAndTrae', ['implement'], 'codex gpt-6.1-sol high @trae'],
  ['ttOutTrae', ['analysis'], 'codex gpt-6.1-sol high @trae'],
  ['ttOutTrae', ['implement'], 'codex gpt-6.1-sol high @trae'],
  ['ttOutTrae', ['research'], 'codex gpt-6.1-sol high @trae'],
  ['ttOutTrae', ['image-gen'], 'codex gpt-6-luna low @main'],
  ['ttOutTrae', ['browser'], 'claude sonnet medium'],
  ['ttOutTraeDown', ['analysis'], 'codex gpt-6.1-sol medium @main'],
  ['traeOnly', ['implement'], 'codex gpt-6.1-sol high @trae'],
  ['macBrowser', ['browser'], 'codex gpt-6.1-sol high @main'],
  ['macBrowser', ['computer-use'], 'codex gpt-6.1-sol high @main'],
  ['macBrowser', ['ui-browser'], 'codex gpt-6.1-sol xhigh @main'],
  ['fresh', ['browser'], 'claude sonnet medium'],
  ['traeBrowserB', ['browser'], 'codex gpt-6.1-sol medium @fixture-b'],
  ['traeBrowserB', ['implement'], 'codex gpt-6.1-sol high @trae'],
  ['ttAndTrae', ['implement', '--exclude-account', 'ttadk'], 'codex gpt-6.1-sol high @trae'],
  ['ttAndTrae', ['implement', '--exclude-account', 'ttadk,trae'], 'codex gpt-6.1-sol high @main'],
  ['ttChatOut', ['lookup'], 'codex gpt-5.6-terra medium @ttadk'], // light row: light list, not Sol
  ['ttChatOut', ['image-gen'], 'DEFER'],
  // Browser order is TTADK Codex → token-ready TRAE → browser-ready personal ChatGPT → Claude.
  // These baseline fixtures have no TRAE token, so their expected picks exercise the remaining rungs.
  ['ttFresh', ['browser'], 'codex gpt-6.1-sol medium @ttadk', 'Chrome must be running'],
  ['ttFresh', ['browser', '--failures', '2'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['browser', '--failures', '3'], 'claude sonnet medium'],
  ['ttNoBrowser', ['browser'], 'claude sonnet medium', 'After proof, stay on that browser'],
  ['fresh', ['browser'], 'claude sonnet medium'],
  ['ttFresh', ['browser', '--exclude-account', 'ttadk'], 'claude sonnet medium'],
  // ui-browser uses the same browser order and keeps its hard effort floor for writes.
  ['ttFresh', ['ui-browser'], 'codex gpt-6.1-sol high @ttadk', 'Chrome must be running'],
  ['ttNoBrowser', ['ui-browser'], 'claude sonnet high'],
  ['ttFresh', ['ui-browser', '--exclude-account', 'ttadk'], 'claude sonnet high'],
  // Never-read hub: route as if Codex has room (as before TTADK existed).
  ['unreadHub', ['implement', '--impact', 'service'], 'codex gpt-6.1-sol high @main', 'routing as if it has room'],
  ['unreadHub', ['image-gen'], 'codex gpt-6-luna low @main'],
  // Low-stakes browser work on the Claude path doesn't wait for Codex.
  ['codexOut', ['browser', '--stakes', 'low'], 'claude sonnet medium'], // browser operations keep the fixed Claude tuple
  // research needs web search: on TTADK only with its search hub set up, else the earlier routing. image-read works there.
  ['ttFresh', ['research'], 'codex gpt-6.1-sol medium @main'],
  ['ttSearch', ['research'], 'codex gpt-6.1-sol high @ttadk', 'local proxy'],
  ['ttSearch', ['docs'], 'codex gpt-6.1-sol high @ttadk', 'never put internal code'],
  ['fresh', ['implement', '--impact', 'service'], 'codex gpt-6.1-sol xhigh @main', 'never put internal code'],
  ['ttSearch', ['research'], 'codex gpt-6.1-sol high @ttadk', 'never put internal code'],
  ['ttSearch', ['research', '--exclude-account', 'ttadk'], 'codex gpt-6.1-sol medium @main'],
  // Without the proxy, research's Codex fallback step stays on a ChatGPT account, never TTADK (no search there).
  ['ttClaudeOver', ['research'], 'codex gpt-6.1-sol medium @main'],
  ['ttFresh', ['image-read'], 'codex gpt-6.1-sol high @ttadk', 'no web search'],
  // TTADK ladders never step back to a weaker Codex model or effort.
  // A light first rung (5.6-Terra) is rung 0, so the Sol escalation starts at medium on failure 1.
  ['ttFresh', ['lookup', '--failures', '2'], 'codex gpt-6.1-sol high @ttadk'], // cheap rows climb to xhigh, not max
  ['ttFresh', ['lookup', '--failures', '3'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['lookup', '--failures', '4'], 'claude sonnet medium'],
  ['ttChatOut', ['debug', '--impact', 'service', '--failures', '1'], 'codex gpt-6.1-sol max @ttadk'],
  ['ttChatOut', ['debug', '--impact', 'service', '--failures', '2'], 'claude opus xhigh'],
  ['ttChatOut', ['debug', '--impact', 'service', '--failures', '3'], 'claude fable high'],
  // Astra (ChatGPT) after free Sol max; with ChatGPT out the science ladder no longer dead-ends after one failure.
  ['ttFresh', ['science', '--impact', 'service', '--failures', '1'], 'codex gpt-6.1-sol max @ttadk'],
  ['ttFresh', ['science', '--impact', 'service', '--failures', '2'], 'codex gpt-6-astra high @main'],
  ['ttChatOut', ['science', '--impact', 'service', '--failures', '1'], 'codex gpt-6.1-sol max @ttadk'],
  // No cost notches on TTADK; high stakes starts a notch up without repeating it.
  ['ttFresh', ['debug', '--impact', 'service', '--auto-check'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['debug', '--impact', 'service', '--auto-check', '--failures', '1'], 'codex gpt-6.1-sol max @ttadk'],
  ['ttFresh', ['implement', '--impact', 'service', '--stakes', 'high'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttFresh', ['implement', '--impact', 'service', '--stakes', 'high', '--failures', '1'], 'codex gpt-6.1-sol max @ttadk'],
  ['ttFresh', ['lookup', '--stakes', 'low'], 'codex gpt-5.6-terra medium @ttadk'], // low stakes stays light
  // A Codex-written change is reviewed by Claude first.
  ['ttFresh', ['review', '--author', 'codex'], 'codex gpt-6.1-sol xhigh @ttadk', 'second TTADK reviewer'],
  ['ttKimi', ['review', '--author', 'codex'], 'codex gpt-6.1-sol xhigh @ttadk', 'Kimi-K3, a different model family'],
  ['ttFresh', ['review-high', '--author', 'codex'], 'claude opus medium'],
  ['fresh', ['review', '--author', 'codex'], 'claude sonnet high'],
  // Claude has no room: a fresh TTADK reviewer stands in instead of deferring or dropping the second opinion.
  ['ttClaudeOver', ['second-opinion', '--against', 'codex'], 'codex gpt-6.1-sol xhigh @ttadk'],
  ['ttClaudeOver', ['design'], 'codex gpt-6.1-sol xhigh @ttadk', 'stands in'],
  ['ttFresh', ['review', '--author', 'claude'], 'codex gpt-6.1-sol high @ttadk'],
  ['ttFresh', ['browser'], 'codex gpt-6.1-sol medium @ttadk', 'Scope safety'],
  // Browser workers get the Chrome pairing clause; code work doesn't (nightly review 2026-11-05: video-agent W258).
  ['claudeOver', ['computer-use'], 'claude sonnet medium', 'select_browser'],
  ['fresh', ['ui-browser'], 'claude sonnet high', 'select_browser'],
  ['fresh', ['implement', '--auto-check'], 'codex gpt-6.1-sol high @main', '!select_browser'],
  // Credential clause in every brief (user-approved 2026-11-11).
  ['quiet', ['lookup'], 'codex gpt-6-luna low @main', 'Forbidden for every worker'],
  ['ttOutTrae', ['analysis'], 'codex gpt-6.1-sol high @trae', 'Forbidden for every worker'],
  // Security excludes TRAE GPT for this task; TTADK GPT and personal accounts are untouched (2026-11-12).
  // A security review is adversarial by default (2026-11-13): no GPT on any account, and with no company non-GPT
  // model listed here the pick is Claude Opus behind the personal-quota gate.
  ['ttOutTrae', ['review-high', '--security'], 'claude opus xhigh', 'describe defensive intent'],
  ['ttOutTrae', ['implement', '--impact', 'service', '--security'], 'codex gpt-6.1-sol high @main'],
  ['ttAndTrae', ['review-high', '--security'], 'claude opus xhigh', 'describe defensive intent'],
  ['ttFresh', ['--security', 'review-high'], 'claude opus xhigh'],
  ['ttFresh', ['implement', '--impact', 'service', '--security'], 'codex gpt-6.1-sol high @ttadk'],
  ['fresh', ['review-high', '--security'], 'claude opus xhigh', 'describe defensive intent'],
  ['fresh', ['implement', '--impact', 'service', '--security'], 'codex gpt-6.1-sol xhigh @main'],
];
const ERRORS = [['fresh', ['implement', '__noimpact']], ['fresh', ['implement', '--impact', 'prod']], ['fresh', ['implement', '--failures', '-1']], ['fresh', ['implement', '--stakes', 'hgih']], ['fresh', ['implement', '--sandbox', 'danger-full-access']], ['fresh', ['second-opinion']], ['fresh', ['nope']], ['fresh', ['review', '--defensive']], ['fresh', ['implement', '--impact', 'service', '--security', '--defensive']], ['fresh', ['review-high', '--security', '--defensive', '--adversarial']], ['fresh', ['second-opinion', '--against', 'codex', '--defensive']]];
{
  const file = path.join(tmp,'exclusion-guard-quota.json'), log = path.join(tmp,'exclusion-guard-log.jsonl');
  const notice = 'a2cb7b2b-15d3-40c4-91c1-f68a33283eb7';
  const ref = `queue:${notice}`, dir = path.join(tmp,'queue-decisions'), card = 'C-20261209-guard';
  fs.mkdirSync(dir,{recursive:true});
  const writeCatalog = (healthy = true) => fs.writeFileSync(file,JSON.stringify({checkedAt:now,codexAccounts:[tt(),tr({healthy})]}));
  const writeNotice = (at, account = 'ttadk') => fs.writeFileSync(path.join(dir,'exclusion-guard.json'),JSON.stringify({noticeId:notice,lastNoticeAt:at,row:{account,model:'gpt-6.1-sol',project:'exclusion-guard',name:'guard'}}));
  const run = (args, options = {}) => routeFixture(ROUTE,['implement','--impact','service','--project','exclusion-guard','--name','guard',...args,'--json'],
    {env:{...process.env,RULES_SHARED:tmp,QUOTA_CACHE:file,CODEX_ACCOUNTS:path.join(tmp,'none.json'),ROUTE_LOG_FILE:log,
      ROUTE_LOG:options.record?'1':'0',ROUTE_NOW:String(now)},dir:tmp,seedExclusions:false});
  writeCatalog();
  const selected = JSON.parse(run([])).pick, lane = `${selected.account}:${selected.model}`;
  const reject = args => assert.throws(() => run(args), error => error.status === 2
    && error.stderr.includes('EXCLUSION_UNJUSTIFIED') && error.stderr.includes(lane)
    && /fresh queue estimate 0 min/.test(error.stderr) && /Retry without the unjustified exclusions:/.test(error.stderr));
  reject(['--exclude-account',selected.account]);
  reject(['--exclude-model',selected.model,'--exclude-reason','my-observation']);
  reject(['--exclude-lane',lane,'--exclude-reason',ref]);
  writeNotice(now,selected.account);
  const honored = JSON.parse(run(['--exclude-lane',lane,'--exclude-reason',ref],{record:true}));
  assert.notEqual(`${honored.pick.account}:${honored.pick.model}`,lane);
  assert.deepEqual(honored.exclusions,[{selector:`exclude-lane:${lane}`,ref,suppliedRefs:[ref],status:'verified'}]);
  assert.ok(honored.why.some(line => line.includes(ref)));
  assert.deepEqual(JSON.parse(honored.pick.workerArgs[honored.pick.workerArgs.indexOf('--routed-seat')+1]).exclusions,honored.exclusions);
  assert.deepEqual(JSON.parse(fs.readFileSync(log,'utf8').trim()).exclusions,honored.exclusions);
  reject(['--exclude-account',selected.account,'--exclude-reason',ref]);
  writeNotice(now-60*60000,selected.account);
  assert.equal(JSON.parse(run(['--exclude-lane',lane,'--exclude-reason',ref])).exclusions[0].status,'verified');
  writeNotice(now-60*60000-1,selected.account);
  reject(['--exclude-lane',lane,'--exclude-reason',ref]);
  const warned = JSON.parse(run(['--exclude-account','not-in-the-catalog']));
  assert.equal(warned.exclusions[0].status,'warned');
  assert.ok(warned.why.some(line => line.startsWith('WARN exclusion ')));
  const cardLog = path.join(tmp,'board','cards.ndjson');
  fs.mkdirSync(path.dirname(cardLog),{recursive:true});
  fs.writeFileSync(cardLog,[{id:card,event:'asked',project:'exclusion-guard',at:new Date(now-1000).toISOString(),routeExclusions:[`exclude-account:${selected.account}`]},
    {id:card,event:'answered',at:new Date(now).toISOString(),approved:true}].map(row=>JSON.stringify(row)).join('\n')+'\n');
  assert.equal(JSON.parse(run(['--exclude-account',selected.account,'--exclude-reason',card])).exclusions[0].ref,card);
  console.log('PASS exclusion guard rejects healthy manual exclusions, verifies matching evidence, rechecks stale evidence, and audits warnings');
}
{
  const deniedHome = path.join(tmp, 'model-denied');
  fs.mkdirSync(deniedHome);
  const record = path.join(deniedHome, 'model-unavailable.json');
  const sol = 'gpt-6.1-sol', terra = 'gpt-5.6-terra';
  S.modelDenial = { claude: [], codex: [
    tt({ home: deniedHome, models: [sol, terra] }),
    tt({ name: 'ttadk-peer', home: path.join(tmp, 'ttadk-peer'), models: [sol] }),
  ] };
  const pick = (...args) => parseRouteJSON(run('modelDenial', ['lookup', '--dry', ...args])).pick;
  try {
    assert.equal(pick('--exclude-account', 'ttadk-peer', '--exclude-model', terra)?.model, sol);
    fs.writeFileSync(record, JSON.stringify({ models: {
      'GPT-6.1-Sol': { reason: 'expired', seenAt: now - 365 * 24 * h, expiredAt: now - 366 * 24 * h },
    } }));
    assert.equal(pick('--exclude-account', 'ttadk-peer')?.model, terra);
    assert.notEqual(pick('--exclude-account', 'ttadk-peer', '--exclude-model', terra)?.model, sol);
    assert.equal(pick('--exclude-account', 'ttadk')?.model, sol);
    assert.equal(pick('--exclude-account', 'ttadk')?.account, 'ttadk-peer');
    console.log('ok   an old TTADK denial removes just that account model from a fresh catalog');
  } catch (error) {
    fail++;
    console.log('FAIL TTADK model denial: ' + error.stack);
  }
}

{
  const shared = path.join(tmp, 'priority-window');
  const env = { RULES_SHARED: shared, ROUTE_REQUEST_ID: 'window-fixture' };
  const noWindow = { ...env, RULES_SHARED: tmp };
  const until = now + 10 * h, ref = 'standing:personal-priority-fixture';
  const policy = (...args) => JSON.parse(execFileSync(process.execPath, [...clock, path.join(path.dirname(ROUTE), 'personal-priority.mjs'), ...args], {
    env: { ...process.env, ...env }, encoding: 'utf8',
  }));
  const read = (args, overrides = env) => JSON.parse(run('priority', [...args, '--dry'], overrides));
  try {
    S.priority = { claude: cl(10, 120), codex: [acc('main', 50, 10, [], { browser: true }), acc('b', 10, 3), tt(), tr()] };
    const normal = read(['analysis'], noWindow);
    assert.ok(normal.pick.company);
    policy('add', new Date(now).toISOString(), new Date(until).toISOString(), ref, 'synthetic decision');
    assert.equal(policy('inspect').active, true);
    for (const args of [['analysis'], ['browser', '--origins', 'example.com'], ['design'], ['analysis', '--background']]) {
      const preferred = read(args);
      assert.ok(preferred.pick.company || preferred.pick.account==='main', args.join(' '));
      if (preferred.pick.account==='main') assert.equal(preferred.pick.approvalRef, ref);
      assert.deepEqual(preferred.needsUserOK, []);
    }
    for (const args of [['claude-tools'], ['analysis', '--exclude-account', 'main'],
      ['analysis', '--exclude-account', 'main,ttadk,trae,claude'], ['implement', '--security'],
      ['review', '--author', 'codex']]) {
      const actual = read(args), expected = read(args, noWindow);
      assert.deepEqual((actual.plan.primary ?? actual.plan.primaryProposal)?.candidate,
        (expected.plan.primary ?? expected.plan.primaryProposal)?.candidate, args.join(' '));
      assert.equal(actual.pick?.approvalRef, expected.pick?.approvalRef);
      assert.equal(actual.executable, expected.executable);
      assert.deepEqual(actual.needsUserOK, expected.needsUserOK);
      assert.deepEqual(actual.why, expected.why);
    }
    const hardAstra = { ...env, PERSONAL_FALLBACK_FILE: path.join(path.dirname(ROUTE), '../references/personal-fallback.json') };
    const hard = read(['implement-hard','--exclude-account','ttadk,trae'], hardAstra);
    assert.equal(hard.pick.account, 'main');
    assert.equal(hard.pick.model, 'gpt-6-astra');
    assert.equal(hard.pick.astraApprovalRef, 'standing:hard-astra-2026-11-17');
    assert.equal(read(['analysis'], hardAstra).pick.model, 'gpt-6.1-sol');
    for (const [used, earlier, reason] of [[87, 83, /projected at reset 95%/], [90, 90, /used 90%/]]) {
      S.priority.codex[0].windows = [wk(used, 10)];
      S.priority.history = { 'codex:main': [{ t: now - 5 * h, used: earlier, resetsAt: until }] };
      const guarded = read(['analysis','--exclude-account','ttadk,trae']);
      assert.equal(guarded.pick.account, 'main');
      assert.ok(!guarded.tellUser.some(line => line.includes('main at '+used+'%') && line.includes('projected')));
    }
    {
      const file = path.join(shared, 'personal-priority-window.json');
      if (fs.existsSync(file)) {
        const saved = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), exhaustAtUsed: 98 }));
        S.priority.history = { 'codex:main': [{ t: now - 5 * h, used: 83, resetsAt: until }] };
        S.priority.codex[0].windows = [wk(97, 10)];
        assert.equal(read(['analysis','--exclude-account','ttadk,trae']).pick.account, 'main');
        S.priority.codex[0].windows = [wk(98, 10)];
        const spent = read(['analysis','--exclude-account','ttadk,trae']);
        assert.equal(spent.pick.account, 'main');
        assert.ok(!spent.tellUser.some(line => line.includes('main at 98%')));
        fs.writeFileSync(file, saved);
      } else assert.fail('window fixture file expected');
    }
    S.priority.codex[0].windows = [wk(10, 9)];
    const earlyReset = read(['analysis']);
    assert.equal(earlyReset.pick.account, normal.pick.account);
    assert.ok(earlyReset.why.some(line => line.includes('fresh weekly quota for this reset is unavailable')));
    const activeAccounts = S.priority.codex;
    S.priority.codex = activeAccounts.map(a => ({ ...a, seenAt: until, ...(a.name === 'main' ? { windows: [wk(5, 178)] } : {}) }));
    const atExpiry = { ROUTE_NOW: String(until), ROUTE_REQUEST_ID: env.ROUTE_REQUEST_ID };
    const expired = run('priority', ['analysis', '--dry'], { ...env, ...atExpiry });
    assert.deepEqual(expired, run('priority', ['analysis', '--dry'], { ...noWindow, ...atExpiry }));
    assert.equal(JSON.parse(expired).pick.account, normal.pick.account);
    S.priority.codex = activeAccounts;
    policy('revoke', ref);
    assert.equal(policy('inspect').active, false);
    assert.deepEqual(read(['analysis']), read(['analysis'], noWindow));
    console.log('ok   personal main-first window, scoped approval, quota thresholds and exact expiry');
  } catch (error) {
    fail++;
    console.error('FAIL personal main-first window', error.message);
  }
}
const revisedCase=(sc,args,want,note)=>{
  const category=args.find(a=>['lookup','extract','analysis','research','implement','implement-hard','debug','science','review','review-high','design','docs','draft','build-run','browser','ui-browser','computer-use','claude-tools','image-gen','image-read','second-opinion'].includes(a));
  let next=want,reason=null;
  if(args.includes('--failures')&&Number(args[args.indexOf('--failures')+1])>0) { next='RETRY';reason='B4: absent actual history uses the first category rung with an explanation and retains the tier floor'; }
  else if(category==='computer-use'&&(!args.includes('--apps')||!S[sc].codex.some(a=>a.desktop))) {next='BLOCKED';reason='V05/V06: require independent desktop evidence and explicit app scope';}

  else if(['ttQuotaOut','ttOutTraeDown'].includes(sc)&&!['image-gen','claude-tools'].includes(category)) {next='PERSONAL';reason='B1/B3: show the ready personal choice and ask before waiting for a company reset';}
  else if(sc==='unreadHub') {next=category==='image-gen'?'BLOCKED':'claude sonnet medium';reason='V03: unknown personal auth is no longer assumed usable';note=null;}
  else if(category==='review'&&args.includes('codex')) {next='claude sonnet high';reason='V16: vendor prose does not attest the author; routine review uses one independent family';note=null;}
  else if(sc==='ttClaudeOver'&&category==='second-opinion') {next='claude opus high';reason='V16/V08: unknown actual author cannot authorize same-family GPT; personal proposal remains gated';}
  if(sc==='ttClaudeOver'&&category==='design') {note=null;reason='Routine design no longer appends a second reviewer';}
  if(category==='docs'&&note==='!review') {note='!review required';reason='Check absence of review requirement, not incidental words in the injected digest';}
  if(category==='debug'&&args.includes('throwaway')&&args.includes('high')) {note='no review';reason='Mandatory review only explicit A–D';}
  if(sc==='ttOutTrae'&&category==='browser') {next='PERSONAL';reason='B7: Claude in Chrome is a ready personal browser choice when company browser quota is unavailable';note=null;}
  if(next!==want||reason) expectationChanges.push({scenario:sc,args,old:want,next,reason});
  return [next,['BLOCKED','DEFER','RETRY','PERSONAL'].includes(next)?null:note];
};
// Optional 4th field: a substring the notes must contain ('!text': must not contain).
for (const [sc,args,oldWant,oldNote] of CASES) {
  const [want,note]=revisedCase(sc,args,oldWant,oldNote);
  try { fs.rmSync(path.join(tmp, 'rr.txt'), { force: true }); } catch {}
  let got;
  try {
    const o = parseRouteJSON(run(sc, args));
    if(want==='RETRY') {
      assert.ok(o.pick||o.plan.rejected.some(r=>r.reason.code==='PROVIDER_QUOTA_DENIED'),'retry has a proposal or explicit quota denial');
      assert.ok(o.why.some(w=>/assumed first category ladder rung/.test(w)));
      assert.ok(!o.plan.reasons?.some(r=>r.code==='PREVIOUS_ATTEMPT_UNKNOWN'));
      if(CODE.includes(args[0])) assert.equal(o.tier,'hard');
    }
    if(want==='PERSONAL') {assert.ok(o.pick&&!o.pick.company);assert.equal(o.kind,'blocked');assert.equal(o.deferred,null);assert.equal(o.pick.command,null);assert.ok(o.needsUserOK.some(w=>/personal quota/.test(w)));}
    got = want==='PERSONAL'?'PERSONAL':want==='RETRY'?'RETRY':want==='BLOCKED'&&o.blocked ? 'BLOCKED' : o.deferred ? 'DEFER' : `${o.pick.vendor} ${o.pick?.model} ${o.pick?.effort}${o.pick?.account ? ` @${o.pick?.account}` : ''}`;
    if (note) {
      const has = (o.allNotes || []).some((x) => x.includes(note.replace(/^!/, '')));
      if (has === note.startsWith('!')) got += ` (notes ${note.startsWith('!') ? 'contain' : 'lack'} "${note.replace(/^!/, '')}")`;
    }
  } catch (e) { got = `ERROR ${String(e.stderr || e.message).split('\n')[0]}`; }
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${args.join(' ').padEnd(36)} ${ok ? got : `want "${want}", got "${got}"`}`);
}
// A user-pasted Playwright Extension token makes TRAE web-browser capable without making it desktop-capable.
// Every subprocess gets an explicit fake path, so this suite never probes or reads the user's real token file.
{
  const browserStates=Object.fromEntries(['ttOutTrae','traeBrowserB','ttAndTrae'].map(sc=>[sc,structuredClone(S[sc])]));
  try {
    const token = path.join(tmp, 'playwright-extension-token');
    fs.writeFileSync(token, 'fixture-playwright-token-do-not-log\n', { mode: 0o600 });
    const env = { PLAYWRIGHT_EXTENSION_TOKEN_FILE: token };
    for(const sc of ['ttOutTrae','traeBrowserB','ttAndTrae']) {
      const a=S[sc].codex.find(a=>a.kind==='trae');
      a.traeBrowser=true;
      a.load={'gpt-6.1-sol':{percent:42,t:now}};
      a.quota={sampledAt:now,daily:{'gpt-6.1-sol':{used:20,limit:80,depleted:false,resetsAt:now+h}}};
    }
    const ttFirst = parseRouteJSON(run('ttFresh', ['browser'], env));
    assert.equal(ttFirst.pick.account, 'ttadk');
    assert.equal(parseRouteJSON(run('ttAndTrae',['browser'],env)).pick.account,'trae');
    const healthyBridge = S.ttAndTrae.codex.find(a=>a.kind==='trae');
    healthyBridge.traeBrowser = false;
    assert.equal(parseRouteJSON(run('ttAndTrae',['browser'],env)).pick.account,'ttadk', 'MCP health failure survives a present pairing file');
    healthyBridge.traeBrowser = true;
    assert.equal(parseRouteJSON(run('ttAndTrae',['ui-browser','--impact','service'],env)).pick.account,'trae');
    const trae = parseRouteJSON(run('ttOutTrae', ['browser', '--origins', 'example.com'], env));
    assert.equal(trae.pick.account, 'trae'); assert.equal(trae.pick.launcher, 'codex-worker');
    assert.equal(trae.pick.sandbox, 'danger-full-access');
    assert.ok(trae.why.some((s) => /TRAE via Playwright extension in the user's Chrome/.test(s)));
    assert.ok(trae.allNotes.some((s) => /not enforced technically on TRAE/.test(s)));
    assert.match(trae.pick.command, /--browser-origins/); assert.match(trae.pick.command, /example\.com/);
    const beforePersonal = parseRouteJSON(run('traeBrowserB', ['browser'], env));
    assert.equal(beforePersonal.pick.account, 'trae');
    const ui = parseRouteJSON(run('ttOutTrae', ['ui-browser'], env));
    assert.equal(ui.pick.account, 'trae'); assert.equal(ui.pick.effort, 'high');
    const desktop = parseRouteJSON(run('traeBrowserB', ['computer-use', '--apps', 'com.apple.Notes'], env));
    assert.equal(desktop.pick.account, 'fixture-b'); assert.notEqual(desktop.pick.account, 'trae');
    assert.ok(desktop.needsUserOK.some((s) => /personal quota/.test(s)));
    S.noDesktopPath={...S.ttOutTrae,codex:S.ttOutTrae.codex.filter(a=>a.kind!=='ttadk')};
    const noPersonalDesktop = parseRouteJSON(run('noDesktopPath', ['computer-use', '--apps', 'com.apple.Notes'], env));
    assert.equal(noPersonalDesktop.pick, null); assert.equal(noPersonalDesktop.blocked, true); assert.ok(noPersonalDesktop.plan.rejected.some(p=>p.reason.code==='CAPABILITY_DESKTOP_TOOL'));
    for(const sc of ['ttOutTrae','traeBrowserB','ttAndTrae']) delete S[sc].codex.find(a=>a.kind==='trae').traeBrowser;
    const absent = parseRouteJSON(run('ttOutTrae', ['browser']));
    assert.equal(absent.pick.vendor, 'claude'); assert.ok(absent.needsUserOK.some((s) => /personal quota/.test(s)));
    const personal = parseRouteJSON(run('traeBrowserB', ['browser']));
    assert.equal(personal.pick.account, 'fixture-b'); assert.ok(personal.needsUserOK.some((s) => /personal quota/.test(s)));
    console.log('ok   TRAE Playwright browser capability: observed free TRAE first, TTADK fallback, personal/Claude, UI floor, token gate, computer-use exclusion');
  } catch (e) { fail++; console.log(`FAIL TRAE Playwright browser capability: ${e.stack}`); }
  finally {Object.assign(S,browserStates);}
}
// User decision 2026-11-13: Codex-family writers default to full access on every account. Reviewers remain read-only;
// test-running reviews get workspace-write, and --sandbox is the only explicit narrower per-task override.
{
  try {
    const routed = (sc, args) => parseRouteJSON(run(sc, args));
    for (const [sc, account] of [['quiet', 'main'], ['ttFresh', 'ttadk'], ['ttOutTrae', 'trae']]) {
      for (const mode of [[], ['--mode', 'default'], ['--mode', 'bypassPermissions']]) {
        const writing = routed(sc, ['implement', '--impact', 'service', ...mode]);
        assert.equal(writing.pick?.account, account); assert.equal(writing.pick.sandbox, 'danger-full-access');
        assert.match(writing.pick?.command, /(?:--sandbox|-s) danger-full-access/);
        assert.match(writing.allNotes[0], /never overwrite, delete or move files outside the task's scope/);
        assert.ok(writing.allNotes.some((n) => /full access: the worker may commit on its task branch if the brief says so; never push to main, never force-push; commits carry no co-author\/tool trailer/.test(n)));
        assert.ok(writing.allNotes.some((n) => /Forbidden for every worker/.test(n)));
        assert.ok(writing.allNotes.some((n) => /follow the Device tasks rule for installs, wipes and backups/.test(n)));
        assert.ok(!writing.allNotes.some((n) => /workspace-write can't run git writes/.test(n)));
      }
      const review = routed(sc, ['review']);
      assert.equal(review.pick?.account, account); assert.equal(review.pick.sandbox, 'read-only');
      assert.equal(routed(sc, ['review', '--runs-tests']).pick.sandbox, 'workspace-write');
      const signing = routed(sc, ['review', '--signing', '--sandbox', 'read-only']);
      assert.equal(signing.blocked,true); assert.equal(signing.pick,null);
      assert.equal(signing.signing, true);
      assert.ok(signing.plan.reasons.some(r=>r.code==='SIGNING_FULL_ACCESS_REQUIRED'));
      const signingWithRes = routed(sc, ['build-run', '--needs-res', '--signing']);
      assert.equal(signingWithRes.kind, 'launch');
      assert.equal(signingWithRes.pick.account, account);
      assert.equal(signingWithRes.pick.sandbox, 'danger-full-access');
      assert.ok(!signingWithRes.pick.workerArgs.includes('--needs-res'));
      assert.ok(signingWithRes.allNotes.includes('The full-access worker uses res directly.'));
    }
    const narrower = routed('quiet', ['implement', '--impact', 'service', '--sandbox', 'workspace-write']);
    assert.equal(narrower.pick.sandbox, 'workspace-write'); assert.match(narrower.pick?.command, /(?:--sandbox|-s) workspace-write/);
    assert.equal(routed('quiet', ['implement', '--impact', 'service', '--sandbox', 'read-only']).pick.sandbox, 'read-only');
    const testedReview = routed('ttFresh', ['review', '--runs-tests']);
    assert.ok(testedReview.allNotes.some((n) => /workspace-write only for test-generated files; the reviewer must not edit/.test(n)));
    const signingLog = path.join(tmp, 'signing-route-log.jsonl');
    parseRouteJSON(run('quiet', ['review', '--signing', '--project', 'fixture', '--name', 'fixture-sign'],
      { ROUTE_LOG: '1', ROUTE_LOG_FILE: signingLog }));
    const signingRecord = parseRouteJSON(fs.readFileSync(signingLog, 'utf8').trim());
    assert.equal(signingRecord.signing, true); assert.equal(signingRecord.pick.account,'main'); assert.equal(signingRecord.executable,true);
    console.log('ok   sandbox/signing defaults: main, TTADK and TRAE signing full; reviews read-only; test runs workspace-write');
  } catch (e) { fail++; console.log(`FAIL sandbox defaults/overrides: ${e.stack}`); }
}
// Both sides of the global-rules/tier-routing merge must survive in commands, notes and route evidence.
{
  try {
    const log = path.join(tmp, 'merged-route-log.jsonl');
    const merged = parseRouteJSON(run('ttFresh', ['review-high', '--author', 'codex', '--project', 'fixture', '--name', 'fixture-T1', '--urgent', '--user-ok', 'ledger:fixture/card-1'], { ROUTE_LOG: '1', ROUTE_LOG_FILE: log }));
    const rec = parseRouteJSON(fs.readFileSync(log, 'utf8').trim());
    assert.equal(rec.tier, 'hard'); assert.equal(rec.tier, merged.tier);
    assert.equal(rec.second?.account, merged.secondOpinion?.account);
    assert.equal(rec.personalApproved, true); assert.equal(merged.blocked,false); assert.equal(rec.approvalRef, 'standing:codex-mandatory-review-2026-11-24');
    assert.ok(merged.pick?.command);
    for (const sc of ['ttFresh', 'ttOutTraeDown', 'fresh']) {
      const routed = parseRouteJSON(run(sc, ['build-run']));
      assert.ok(routed.allNotes.some((s) => /heavy-build\.sh.*ONE-process wrapper.*res take-build\/wait-build\/return-build.*res v1\.5.*acquire a build hold plus one admitted lane together.*holding neither resource while waiting for the other/.test(s)));
      assert.ok(routed.allNotes.some((s) => /only for genuine local heavy compute.*remote pipeline deploys and CI runs never take one.*--no-local-build/.test(s)));
      assert.ok(routed.allNotes.some((s) => /Unknown\/stale metrics close admission; legacy unweighted holds require drain/.test(s)));
      assert.ok(routed.allNotes.some((s) => /main mini.*weighted heavy\/medium\/light.*fresh measured load.*normal pressure.*IDs are handles, not numbered capacity.*12% RAM/.test(s)));
      assert.ok(!routed.allNotes.some((s) => /at most 3 concurrent heavy builds/.test(s)));
    }
    for (const sc of ['unreadHub']) {
      const routed = parseRouteJSON(run(sc, ['analysis']));
      assert.ok(routed.allNotes.some((s) => /list --limit 1.*only if unreachable.*global-rules owner/.test(s)));
    }
    console.log('ok   merged tier routing, worker digest, approvals and resource/hub notes');
  } catch (e) { fail++; console.log(`FAIL merged tier/global rules: ${e.message}`); }
}
// Second-opinion account: the extra underused-quota Codex review spends ChatGPT quota (never TTADK); a cross-vendor
// Codex second opinion follows TTADK first.
// The extra underused review follows the review policy (user, 2026-11-07): only code that needs a review anyway, never on
// a review itself, and never on a TTADK device.
for (const [sc, args, want] of [
  ['ttFresh', ['review'], 'none'],
  ['ttFresh', ['review-high', '--failures', '2'], 'none'], // Opus pick (after Sol xhigh, Sol max) → Sol second on TTADK
  ['ttFresh', ['review-high'], 'none'], // Sol pick → Opus second (Claude keeps the high-stakes pair)
  ['fresh', ['review'], 'none'],
  ['fresh', ['implement-hard', '--impact', 'release'], 'none'],
  ['fresh', ['implement-hard', '--impact', 'throwaway'], 'none'],
  ['fresh', ['implement-hard', '--impact', 'service'], 'none'],
  ['ttFresh', ['implement-hard', '--impact', 'release', '--exclude-account', 'ttadk'], 'none'],
]) {
  let got;
  try { got = parseRouteJSON(run(sc, args)).secondOpinion?.account ?? 'none'; } catch (e) { got = `ERROR ${String(e.stderr || e.message).split('\n')[0]}`; }
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${(args.join(' ') + ' (2nd account)').padEnd(36)} ${ok ? got : `want "${want}", got "${got}"`}`);
}
// user-approved 2026-11-11 retro: shell parsing must deliver the whole credential rule as one config argument.
for (const [sc, args] of [['quiet', ['lookup']], ['ttSearch', ['lookup']], ['quiet', ['draft']], ['quiet', ['second-opinion', '--against', 'claude']]]) {
  let ok = false;
  try {
    const routed = parseRouteJSON(run(sc,args,{TEST_APPROVE:true}));
    const printed = routed.pick?.command;
    const inner = printed.match(/-- (?:\/bin\/)?sh -c (.*)$/);
    if (!inner) {
      const digest = loadDigest(), prefix = `Global worker rules ${digest.version}: `;
      const rule = routed.allNotes.find(n => n.startsWith(prefix))?.slice(prefix.length);
      assert.ok(rule?.includes('never read, copy, load or inject LOGIN'));
      assert.ok(rule.split('\n').every(line => digest.coreWorker.includes(line)), 'displayed rules must come from the current digest');
      ok = true;
      continue;
    }
    const command = execFileSync('/bin/sh', ['-c', `printf '%s' ${inner[1]}`], { encoding: 'utf8' });
    assert.match(printed, /--inject-rules on /);
    const quoted = command.match(/ -c ("\$ORCHESTRATOR_WORKER_RULES_CONFIG") --json/)[1];
    const config = execFileSync(process.execPath, [path.join(path.dirname(ROUTE), 'run-tracked.mjs'), '--inject-rules', 'on',
      '--', '/bin/sh', '-c', `printf '%s' ${quoted}`], { encoding: 'utf8', env: { ...process.env, RULES_SHARED: tmp, ORCHESTRATOR_OWNER: '' } });
    const rule = parseRouteJSON(config.slice('developer_instructions='.length));
    const digest = loadDigest();
    ok = rule.startsWith(`Global worker rules ${digest.version}\n`)&&rule.includes('never read, copy, load or inject LOGIN')
      &&rule.split('\n').slice(1).every(line=>digest.worker.includes(line));
  } catch {}
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} exec credential     ${sc} ${args.join(' ')}`);
}
// Every TTADK worker searches through the proxy: a TTADK codex exec brings the proxy up first; nothing else does.
for (const [sc, args, want] of [
  ['ttSearch', ['lookup'], true],
  ['ttSearch', ['research'], false],
  ['ttFresh', ['lookup'], false],
  ['fresh', ['lookup'], false],
]) {
  let got;
  try { got = /--account ttadk proxy >\/dev\/null && /.test(parseRouteJSON(run(sc, args)).pick?.command ?? ''); } catch (e) { got = `ERROR ${String(e.stderr || e.message).split('\n')[0]}`; }
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${(args.join(' ') + ' (proxy first)').padEnd(36)} ${ok ? got : `want ${want}, got ${got}`}`);
}
// The second reviewer of Codex-written code is Kimi-K3 on TTADK when the gateway lists it, else Sol.
for (const [sc, want] of [['ttKimi', 'none'], ['ttFresh', 'none']]) {
  let got;
  try { const so = parseRouteJSON(run(sc, ['review', '--author', 'codex'])).secondOpinion; got = so ? `${so.model} ${so.effort} @${so.account}` : 'none'; } catch (e) { got = 'ERROR'; }
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${'review --author codex (2nd)'.padEnd(36)} ${ok ? got : `want "${want}", got "${got}"`}`);
}
// computer-use passes the allowed apps to the worker.
{
  let got;
  try { got = parseRouteJSON(run('ttFresh', ['computer-use', '--apps', 'com.apple.calculator,com.apple.Notes'])).pick?.command ?? ''; } catch (e) { got = 'ERROR'; }
  const ok = got.includes("--computer-use-apps 'com.apple.Notes,com.apple.calculator'");
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ttFresh             computer-use --apps (command)        ${ok ? 'has --computer-use-apps' : got.slice(0, 120)}`);
}
// Redemption prompt only when the work really lands on the card account.
for (const [sc, args, want] of [
  ['ttCard', ['docs'], false],
  ['ttCard', ['image-gen'], true],
  ['pickExcluded', ['implement', '--impact', 'service', '--exclude-account', 'main'], true],
  ['bothSpent', ['implement', '--impact', 'service'], true],
]) {
  let got;
  try { const o = parseRouteJSON(run(sc, args)); got = !!o.redeemFirst; } catch (e) { got = `ERROR ${String(e.stderr || e.message).split('\n')[0]}`; }
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${(args.join(' ') + ' (redeem)').padEnd(36)} ${ok ? got : `want ${want}, got ${got}`}`);
}
// Rotation: two accounts with deadlines inside 48h alternate across launches.
{
  try { fs.rmSync(path.join(tmp, 'rr.txt'), { force: true }); } catch {}
  const a = parseRouteJSON(run('cardDeadline', ['implement'])).pick?.account, b = parseRouteJSON(run('cardDeadline', ['implement'])).pick?.account;
  const ok = a === 'fixture-b' && b === 'main'; // BC-30: nondry personal dispatches advance the locked counter.
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} cardDeadline        rotation                             ${a} then ${b}`);
}
for (const [sc, args] of ERRORS) {
  let ok = false;
  try { run(sc, args); } catch (e) { ok = e.status === 2; }
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${args.join(' ').padEnd(36)} rejected`);
}
// Model catalog (review-data.mjs): read from main's home even when the caller runs under TTADK's CODEX_HOME (the nightly
// TTADK worker did, 2026-11-08, and saved TTADK's catalog as the main baseline).
{
  const { codexCatalog } = await import('../lib/state.mjs');
  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nprintf \'{"models":[{"slug":"%s"}]}\' "$CODEX_HOME"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: path.join(tmp, 'ttadk') };
  const reg = { main: { home: path.join(tmp, 'main') }, ttadk: { kind: 'ttadk', home: path.join(tmp, 'ttadk') } };
  const got = codexCatalog({ reg, env }).codex.map((m) => m.slug).join(',');
  const ok = got === path.join(tmp, 'main');
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} catalog source      caller CODEX_HOME=ttadk               ${ok ? 'main' : `got ${got}`}`);
}
// TTADK quota used up (no TRAE): personal quota needs the user's OK, high stakes too (user, 2026-11-09); --urgent doesn't.
{
  const gate = (args) => parseRouteJSON(run('ttQuotaOut', args)).needsUserOK.some((n) => /^personal quota:/.test(n));
  const cases = [[gate(['analysis']), true], [gate(['implement', '--impact', 'service']), true], [gate(['analysis', '--urgent']), true], [gate(['implement', '--impact', 'service', '--stakes', 'high']), true]];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ttQuotaOut gate     ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// TRAE: no personal-quota gate while it can take TTADK's work; the gate returns when both company accounts are out; TRAE launches use
// its own model ids and traecli for exec.
{
  const o = (sc, args) => parseRouteJSON(run(sc, args));
  const gate = (sc, args) => o(sc, args).needsUserOK.some((n) => /^personal quota:/.test(n));
  const exec = o('ttOutTrae', ['analysis']).pick?.command ?? '';
  const worker = o('ttOutTrae', ['implement', '--impact', 'service']).pick?.command ?? '';
  const cases = [[gate('ttOutTrae', ['analysis']), false], [gate('ttOutTraeDown', ['analysis']), true],
    [/--account trae start .*--model GPT-6\.1-Sol /.test(exec), true], [/--account trae start .*--model GPT-6\.1-Sol /.test(worker), true],
    [exec.includes('--route-args'), true]];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} trae gate/launch    ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')} (exec: ${exec.slice(0, 90)})` : ''}`);
}
// Both company accounts have the max-effort exemption (user, 2026-11-15).
{
  const maxGate = (sc, args) => {
    const o = parseRouteJSON(run(sc, args));
    return [o.pick?.account, o.pick?.effort, o.needsUserOK.includes('max effort')];
  };
  // Explicit actuals test the max exemption independently of history fallback.
  const max = ['implement-hard','--impact','release','--failures','1','--actual','codex:gpt-6.1-sol:xhigh@trae','--exclude-model','gpt-6-astra'];
  const cases = [
    [maxGate('ttFresh',max),['ttadk','max',false]],
    [maxGate('ttAndTrae',max),['trae','max',false]],
    [maxGate('ttOutTrae',max),['trae','max',false]],
    [maxGate('traeOnly',max),['trae','max',false]],
    [maxGate('ttOutTrae',[...max,'--urgent']),['trae','max',false]],
    [maxGate('ttOutTrae',['implement-hard','--impact','release']),['trae','xhigh',false]],
  ];
  const bad = cases.map(([got, want], i) => (JSON.stringify(got) === JSON.stringify(want) ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} max account gate    ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// TRAE vs native Codex comparison (review-data.mjs, user 2026-11-08): harness attribution, Fisher's exact test, verdicts.
{
  const { harnessOf, fisherExact, compareHarness, effectiveFirst, effectiveAccepted } = await import('../lib/state.mjs');
  const pk = (account, model = 'gpt-6.1-sol', vendor = 'codex') => ({ vendor, model, effort: 'high', account });
  const outs = (n, pass, account, category = 'implement') => Array.from({ length: n }, (_, i) => ({ first: pk(account), category, result: i < pass ? 'pass' : 'rework', rounds: i < pass ? 0 : 1 }));
  const worse = compareHarness([...outs(10, 2, 'trae'), ...outs(10, 9, 'ttadk')], { trae: { kind: 'trae' } });
  const even = compareHarness([...outs(10, 8, 'trae'), ...outs(10, 8, 'main')], { trae: { kind: 'trae' } });
  const few = compareHarness([...outs(3, 0, 'trae'), ...outs(3, 3, 'b')], { trae: { kind: 'trae' } });
  const substituted = { project: 'p', name: 'actual', first: pk('ttadk'), accepted: pk('main'), actual: [pk('trae'), pk('trae', 'deepseek-v4-pro')], result: 'pass' };
  const mixedRun = { ...substituted, name: 'mixed', actual: [pk('main'), pk('trae')], result: 'fail', cause: 'infra' };
  const actualComparison = compareHarness([substituted, mixedRun, ...outs(1, 1, 'ttadk')]);
  const cases = [
    [harnessOf(pk('trae'), { trae: { kind: 'trae' } }), 'trae'], [harnessOf(pk('ttadk')), 'codex'], [harnessOf(pk('main', 'opus', 'claude')), 'claude'],
    [Math.abs(fisherExact(1, 9, 11, 3) - 0.0028) < 0.0005, true], [fisherExact(5, 5, 5, 5) > 0.99, true],
    [worse.rows.find((r) => r.key === 'gpt-6.1-sol')?.verdict, 'TRAE significantly worse'],
    [even.rows.find((r) => r.key === 'gpt-6.1-sol')?.verdict, 'no significant difference'],
    [/too few/.test(few.rows.find((r) => r.key === 'gpt-6.1-sol')?.verdict ?? ''), true],
    [worse.rows.some((r) => r.key === 'gpt-6.1-sol / implement'), true],
    [effectiveFirst(substituted).account, 'trae'], [effectiveAccepted(substituted).model, 'deepseek-v4-pro'],
    [effectiveFirst({ first: pk('main') }).account, 'main'], [effectiveAccepted({ accepted: pk('b') }).account, 'b'],
    [actualComparison.rows[0].trae.tasks, 1], [actualComparison.rows[0].codex.tasks, 1],
    [actualComparison.mixed.length, 1], [actualComparison.mixed[0].task, 'p/mixed'], [actualComparison.mixed[0].cause, 'infra'],
    [compareHarness([substituted]).onlyTrae[0], 'gpt-6.1-sol: 1 on TRAE, none on Codex'],
    [compareHarness([{ ...substituted, actual: [pk('main'), pk('main', 'opus', 'claude')] }]).mixed.length, 1],
  ];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} trae vs codex       ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// TRAE whole-account pauses (lib/trae-health.mjs, user 2026-11-08): transient failures back off 5/10/20/30 min;
// auth starts at 30 min, hard failures back off; a success clears everything; auth lifts once logged in again.
{
  const { pauseDecision, failureKind, noteFailure, noteSuccess, readPause, liftAuthPause } = await import('../lib/trae-health.mjs');
  const t0 = 1_800_000_000_000, m = 60000, q = "We're sorry, the request queue size is exceed. Please wait and try again later.";
  const home = fs.mkdtempSync(path.join(tmp, 'trae-'));
  noteFailure(home, q, t0); const one = readPause(home, t0 + m);
  const p1 = noteFailure(home, q, t0 + 2 * m);                       // 1st pause: 5 min
  noteFailure(home, q, t0 + 8 * m); const p2 = noteFailure(home, q, t0 + 9 * m);   // after it: 10 min
  noteFailure(home, q, t0 + 20 * m); const p3 = noteFailure(home, q, t0 + 21 * m); // 20 min
  noteSuccess(home); const cleared = readPause(home, t0 + 22 * m);
  noteFailure(home, q, t0 + 30 * m); const p4 = noteFailure(home, q, t0 + 31 * m); // back to 5 after a success
  const ah = fs.mkdtempSync(path.join(tmp, 'trae-auth-'));
  const pa = noteFailure(ah, '401 Unauthorized: token expired', t0); liftAuthPause(ah); const lifted = readPause(ah, t0 + m);
  const cases = [
    [failureKind(q), 'transient'], [failureKind('403 Forbidden: quota exceeded'), 'hard'], [failureKind('not logged in'), 'auth'],
    [failureKind('stream disconnected before completion: Model access temporarily restricted.'), 'hard'],
    [pauseDecision([{ t: t0, why: q }], t0 + m), null],
    [pauseDecision([{ t: t0, why: q }, { t: t0 + 20 * m, why: q }], t0 + 21 * m), null],
    [pauseDecision([{ t: t0, why: 'account banned' }], t0 + m)?.pausedUntil, t0 + 30 * m],
    [pauseDecision([{ t: t0, why: '403 Forbidden: quota exceeded' }], t0 + m, 1)?.pausedUntil, t0 + 60 * m],
    [pauseDecision([{ t: t0, why: '403 Forbidden: quota exceeded' }], t0 + m, 7)?.pausedUntil, t0 + 240 * m],
    [pauseDecision([{ t: t0, why: q }, { t: t0 + m, why: q }], t0 + 2 * m, 9)?.pausedUntil, t0 + 31 * m],
    [one, null], [p1?.pausedUntil, t0 + 7 * m], [p2?.pausedUntil, t0 + 19 * m], [p3?.pausedUntil, t0 + 41 * m],
    [cleared, null], [p4?.pausedUntil, t0 + 36 * m], [pa?.pausedUntil, t0 + 30 * m], [lifted, null],
  ];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} trae pause          ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// Personal quota only after asking (user, 2026-11-09): company accounts excluded by the orchestrator, or a TRAE-only
// device with TRAE down, still ask; image generation (a standing exception) and company work don't.
{
  const ok = (sc, args) => parseRouteJSON(run(sc, args)).needsUserOK.some((n) => /^personal quota:/.test(n));
  const cases = [[ok('ttAndTrae', ['implement', '--impact', 'service', '--exclude-account', 'ttadk,trae']), true],
    [ok('ttAndTrae', ['implement', '--impact', 'service', '--exclude-account', 'ttadk']), false],
    [ok('ttAndTrae', ['implement', '--impact', 'service']), false], [ok('ttOutTrae', ['image-gen']), false],
    [ok('ttOutTraeDown', ['analysis', '--stakes', 'high']), true], [ok('ttOutTraeDown', ['analysis', '--urgent']), true],
    [ok('traeOnly', ['implement', '--impact', 'service', '--exclude-account', 'trae']), true], [ok('fresh', ['implement', '--impact', 'service']), false]];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} personal-quota ask  ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// No silent holds: company-device personal fallbacks ask; personal-only devices have standing permission.
{
  const ok = (sc, args) => parseRouteJSON(run(sc, args)).needsUserOK.length > 0;
  const cases = [[ok('codexOut', ['lookup', '--stakes', 'low']), true], [ok('codexOutClaudeOver', ['implement', '--impact', 'service']), true],
    [ok('codex5h', ['implement', '--impact', 'service']), true], [ok('ttUnhealthy', ['implement', '--impact', 'service']), true],
    [ok('ttUnhealthy', ['implement', '--impact', 'service', '--urgent']), true], [ok('codexOut', ['lookup', '--stakes', 'low', '--urgent']), true]];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} no silent hold      ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// Hub panic window (lib/state.mjs recentPanic, 2026-11-09): only panics in the last 30 min, since the last banner.
{
  const { recentPanic } = await import('../lib/state.mjs');
  const now = Date.parse('2026-11-10T06:30:00Z');
  const banner = 'TRAE CLI app-server (WebSockets)\n  listening on: ws://127.0.0.1:47324\n';
  const at = (t) => `\x1b[2m${t}\x1b[0m ERROR codex_core: something\n`;
  const panic = "thread 'tokio-runtime-worker' (1) panicked at core-plugins/src/store.rs:98:35:\nplugin cache root should be absolute: Too many open files in system\n";
  const cases = [
    [recentPanic(banner + at('2026-11-10T05:26:12Z') + panic + at('2026-11-10T06:12:25Z'), now, now), null],
    [recentPanic(banner + at('2026-11-10T06:20:00Z') + panic, now, now) != null, true],
    [recentPanic('codex app-server (WebSockets)\n' + panic + banner, now, now), null],
    [recentPanic(banner + panic, now, now) != null, true],
    [recentPanic(banner + panic, now, now - 3 * 3600000), null],
  ];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} hub panic window    ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// AU-6: non-code rework stays separate from first-pass success and model code-rework rounds.
// Unknown causes retain legacy code-rework treatment; retry guidance is unchanged.
{
  const { modelView, dedupeOutcomes } = await import('../lib/state.mjs');
  const view = (outcome) => {
    const row = modelView(outcome);
    return { result: row.result, nonCodeRework: row.nonCodeRework === true, rounds: row.rounds };
  };
  const r = (cause) => view({ result: 'rework', rounds: 2, cause });
  const codeRework = { result: 'rework', nonCodeRework: false, rounds: 2 };
  const nonCodeRework = { result: 'rework', nonCodeRework: true, rounds: null };
  const note = (args) => parseRouteJSON(run('fresh', args)).allNotes.some((n) => /new defect of the same kind/.test(n));
  const corrected = dedupeOutcomes([{ t: 1, project: 'p', name: 'cause', result: 'rework', rounds: 2, cause: 'code' },
    { t: 2, project: 'p', name: 'cause', correction: true, cause: 'infra' }])[0];
  const cases = [[r('code'), codeRework], [r(undefined), codeRework],
    [r('infra'), nonCodeRework], // #2: infrastructure rework is not first-pass success.
    [r('spec'), nonCodeRework], // #3: specification rework is not first-pass success.
    [r('scope'), nonCodeRework], // #4: scope rework is not first-pass success.
    [note(['implement', '--impact', 'service', '--failures', '2']), true], [note(['implement', '--impact', 'service', '--failures', '1']), false],
    [note(['research', '--failures', '2']), false],
    // #8: correcting the cause reclassifies rework without moving its completion date.
    [{ ...view(corrected), completedAt: corrected.completedAt, correctedAt: corrected.correctedAt, t: corrected.t },
      { ...nonCodeRework, completedAt: 1, correctedAt: 2, t: 1 }]];
  const bad = cases.flatMap(([got, want], i) => { try { assert.deepEqual(got, want); return []; } catch { return [i]; } });
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} rework causes       ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// Outcome join (outcome.mjs / review-data.mjs): prefix-tolerant, fix rounds fold in, reviews and look-alike suffixes don't.
{
  const { outcomeOwns, isReviewDecision } = await import('../lib/state.mjs');
  const d = (name, category = 'implement', project = 'p') => ({ project, name, category });
  const cases = [
    [outcomeOwns('lynx-view', 'T17', d('lynx-view-T17', 'debug', 'lynx-view')), true],
    [outcomeOwns('lynx-view', 'lynx-view-T17', d('T17', 'debug', 'lynx-view')), true],
    [outcomeOwns('p', 'W1', d('W1-fix2')), true],
    [outcomeOwns('p', 'cloud-device', d('cloud-device-research')), true],
    [outcomeOwns('p', 'macbook', d('macbook-repo-audit', 'implement', 'q')), false],
    [outcomeOwns('p', 'W27', d('W277')), false],
    [isReviewDecision(d('W277-R', 'implement')), true],
    [isReviewDecision(d('W268-mr2-review', 'review')), true],
    [isReviewDecision(d('secretary-macbook-repo-audit', 'analysis')), false],
  ];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} outcome join        ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// One outcome per task (review-data.mjs, nightly review 2026-11-09): duplicates merge — latest result, most rounds.
{
  const { dedupeOutcomes } = await import('../lib/state.mjs');
  const pk = { vendor: 'codex', model: 'gpt-6.1-sol', effort: 'high', account: 'ttadk' };
  const o = (t, project, name, result, rounds, extra = {}) => ({ t, kind: 'outcome', project, name, result, rounds, first: pk, ...extra });
  const out = dedupeOutcomes([
    o(1, 'lynx-view', 'lynx-view-T17', 'pass', 2), o(5, 'lynx-view', 'lynx-view-T17', 'pass', 0),             // re-record said 0 rounds
    o(2, 'video-agent', 'W285G', 'pass', 0), o(3, 'video-agent', 'W285G', 'rework', 2, { first: null }), o(4, 'video-agent', 'W285G', 'rework', 3),
    o(2, 'lynx-view', 'T18', 'pass', 0), o(6, 'lynx-view', 'lynx-view-T18', 'fail', null, { reviewed: true }), // prefix-tolerant
    o(1, 'video-agent', 'W27', 'pass', 0), o(1, 'video-agent', 'W277', 'pass', 0),                             // different tasks
    o(1, 'p', 'X', 'pass', 0), o(2, 'q', 'X', 'pass', 0),                                                       // different projects
  ]);
  const get = (p, n) => out.find((x) => x.project === p && x.name.endsWith(n));
  const base = o(1, 'p', 'fix', 'rework', 2, { reviewed: true, cause: 'code', retries: 3, minutes: 40 });
  const correction = { t: 2, project: 'p', name: 'p-fix', correction: true, result: 'pass', rounds: 0 };
  const fixed = dedupeOutcomes([correction, base])[0];
  const laterNormal = dedupeOutcomes([base, correction, o(3, 'p', 'fix', 'rework', 9)])[0];
  const twice = dedupeOutcomes([{ ...correction, t: 4, result: 'fail', rounds: null, reviewed: false, cause: null, retries: 0 }, base, correction])[0];
  const cases = [
    [out.length, 7],
    [get('lynx-view', 'T17').rounds, 2], [get('lynx-view', 'T17').t, 5], [get('lynx-view', 'T17').dupes, 2],
    [get('video-agent', 'W285G').result, 'rework'], [get('video-agent', 'W285G').rounds, 3], [get('video-agent', 'W285G').first?.account, 'ttadk'],
    [get('lynx-view', 'T18').result, 'fail'], [get('lynx-view', 'T18').reviewed, true], [get('lynx-view', 'T18').rounds, 0],
    [get('video-agent', 'W27').dupes, 1],
    [fixed.result, 'pass'], [fixed.rounds, 0], [fixed.corrected, true], [fixed.dupes, 1], [fixed.reviewed, true], [fixed.retries, 3],
    [fixed.minutes, 40], [fixed.correctionFrom.rounds, 2], [fixed.correctedAt, 2],
    [laterNormal.result, 'pass'], [laterNormal.rounds, 0], [laterNormal.dupes, 2], [laterNormal.t, 3],
    [twice.result, 'fail'], [twice.rounds, null], [twice.reviewed, false], [twice.cause, null], [twice.retries, 0],
    [twice.corrections, 2], [twice.correctedAt, 4], [dedupeOutcomes([correction]).length, 0],
  ];
  const bad = cases.map(([got, want], i) => (got === want ? null : i)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} outcome dedupe      ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
{
  const { noteFailure, claimProbes, startPlanProbe, planProbeResult, probeResult, noteSuccess, readPause, readPoolPauses, failureKind,
    planAllowsModel } = await import('../lib/trae-health.mjs');
  const home = fs.mkdtempSync(path.join(tmp, 'trae-plan-'));
  const sol = 'gpt-6.1-sol', astra = 'gpt-6-astra', gem = 'gemini-3.1-pro-preview', minute = 60000;
  const denial = JSON.stringify({ codexErrorInfo: 'usageLimitExceeded',
    message: 'You have exceeded your usage quota for this period. https://ark.bytedance.net/subscription/agent-plan-enterprise' });
  assert.equal(failureKind(denial), 'plan-quota');
  assert.equal(failureKind('see https://ark.bytedance.net/subscription/agent-plan-enterprise'), 'plan-quota');
  assert.equal(failureKind('daily quota exhausted'), 'hard');
  const scenario = S.traePlan = { ...S.traeOnly, codex: S.traeOnly.codex.map(a => a.kind === 'trae' ? { ...a, home } : a) };
  const preview = () => parseRouteJSON(run('traePlan', ['implement']));
  assert.equal(preview().pick?.account, 'trae');
  // The hold must persist even if the budget and its 30-minute probe deadline look favorable; it is model-scoped.
  noteFailure(home, denial, now - h, sol);
  let pause = readPause(home, now);
  assert.equal(pause.since, now - h);
  assert.equal(pause.model, sol);
  assert.deepEqual(pause.denied, [sol]);
  assert.deepEqual(pause.exempt, []);
  assert.equal(planAllowsModel(pause, sol), false);
  assert.equal(planAllowsModel(pause, gem), false);
  assert.deepEqual(readPoolPauses(home, now), {});
  assert.ok(preview().why.some(line => line.includes('PLAN QUOTA EXHAUSTED')));
  assert.notEqual(preview().pick?.account, 'trae');
  // A success from a model outside the incident only exempts that model; the pause and its alert state stay active.
  noteSuccess(home, astra, now);
  pause = readPause(home, now);
  assert.ok(pause, 'an unrelated turn completion cannot clear the plan incident');
  assert.deepEqual(pause.exempt, [astra]);
  assert.equal(planAllowsModel(pause, astra), true);
  assert.equal(planAllowsModel(pause, sol), false);
  const exemptPick = parseRouteJSON(run('traePlan', ['implement', '--exclude-account', 'main']));
  assert.equal(exemptPick.pick?.account, 'trae');
  assert.equal(exemptPick.pick?.model, astra);
  // A model that was exempt and is then denied moves back into denied.
  noteFailure(home, denial, now + minute, astra);
  pause = readPause(home, now + minute);
  assert.deepEqual(pause.denied, [sol, astra]);
  assert.deepEqual(pause.exempt, []);
  // The recovery probe targets the denied primary model, never an arbitrary listed model.
  const claimAt = now + 30 * minute;
  const [first] = claimProbes(home, claimAt, [astra, gem, sol]);
  assert.equal(first.scope, 'plan');
  assert.equal(first.model, sol);
  assert.deepEqual(claimProbes(home, claimAt, [astra, gem, sol]), []);
  assert.equal(planProbeResult(home, sol, first.claim, true, claimAt), false);
  assert.equal(startPlanProbe(home, sol, first.claim, claimAt), true);
  assert.equal(startPlanProbe(home, sol, first.claim, claimAt), false);
  assert.equal(planProbeResult(home, sol, first.claim, false, claimAt + minute, denial), true);
  assert.deepEqual(claimProbes(home, claimAt + 29 * minute, [astra, gem, sol]), []);
  assert.equal(readPause(home, claimAt + 30 * minute).lastProbeAt, claimAt);
  const [second] = claimProbes(home, claimAt + 30 * minute, [astra, gem, sol]);
  assert.equal(second.model, sol, 'a failed primary probe is retried as the recovery probe');
  assert.equal(planProbeResult(home, sol, first.claim, true, claimAt + 30 * minute), false);
  assert.equal(startPlanProbe(home, sol, second.claim, claimAt + 30 * minute), true);
  assert.equal(planProbeResult(home, sol, second.claim, true, claimAt + 31 * minute), true);
  assert.equal(readPause(home, claimAt + 31 * minute), null);
  assert.equal(preview().pick?.account, 'trae');
  const familyPause = noteFailure(home, 'daily quota exhausted', claimAt + 31 * minute, sol);
  const [familyProbe] = claimProbes(home, familyPause.pausedUntil);
  assert.equal(probeResult(home, sol, false, denial, familyPause.pausedUntil, familyProbe.claim), true);
  assert.equal(readPause(home).kind, 'plan-quota');
  assert.equal(readPause(home).since, now - h, 'a re-denial within an hour keeps the incident original since');
  assert.equal(readPoolPauses(home, familyPause.pausedUntil).gpt.pausedUntil, familyPause.pausedUntil);
  delete S.traePlan;
  console.log('ok   TRAE plan denial, model-scoped exemption, denied-model recovery probe and original since');
}
{
  const { noteFailure, claimProbes, startPlanProbe, planProbeResult, noteSuccess, readPause, failureKind, planAllowsModel } =
    await import('../lib/trae-health.mjs');
  const minute = 60000, denial = 'usage quota for this period';
  const sol = 'gpt-6.1-sol', astra = 'gpt-6-astra', gem = 'gemini-3.1-pro-preview', flash = 'deepseek-v4.1-flash';
  // Unknown denied model: the recovery probe falls back to the first routable GPT model, skipping non-GPT entries.
  const unknown = fs.mkdtempSync(path.join(tmp, 'trae-plan-unknown-'));
  noteFailure(unknown, denial, now);
  const [fallback] = claimProbes(unknown, now + 30 * minute, [gem, sol, astra]);
  assert.equal(fallback.scope, 'plan');
  assert.equal(fallback.model, sol);
  assert.equal(startPlanProbe(unknown, sol, fallback.claim, now + 30 * minute), true);
  assert.equal(planProbeResult(unknown, sol, fallback.claim, true, now + 30 * minute + 1), true);
  assert.equal(readPause(unknown, now + 30 * minute + 1), null);
  // A primary model no longer listed falls back to the first routable GPT model, skipping exempt and paused ones.
  const gone = fs.mkdtempSync(path.join(tmp, 'trae-plan-gone-'));
  noteFailure(gone, denial, now, 'gpt-5.5');
  noteSuccess(gone, astra, now + 1);
  assert.deepEqual(readPause(gone, now + 1).exempt, [astra]);
  const [replacement] = claimProbes(gone, now + 30 * minute, [astra, gem, sol]);
  assert.equal(replacement.model, sol);
  const gonePaused = fs.mkdtempSync(path.join(tmp, 'trae-plan-gone-paused-'));
  noteFailure(gonePaused, denial, now, 'gpt-5.5');
  noteFailure(gonePaused, 'gpt-6-astra is unavailable because its metadata could not be resolved', now + 1, astra);
  const [unpaused] = claimProbes(gonePaused, now + 30 * minute, [astra, gem, sol]);
  assert.equal(unpaused.model, sol);
  // A primary still listed wins over other GPT models regardless of list order.
  const primary = fs.mkdtempSync(path.join(tmp, 'trae-plan-primary-'));
  noteFailure(primary, denial, now, astra);
  const [chosen] = claimProbes(primary, now + 30 * minute, [sol, astra]);
  assert.equal(chosen.model, astra);
  // Success of any other model denied during this incident clears the pause.
  const deniedPair = fs.mkdtempSync(path.join(tmp, 'trae-plan-denied-pair-'));
  noteFailure(deniedPair, denial, now, sol);
  noteFailure(deniedPair, denial, now + 1, astra);
  noteSuccess(deniedPair, astra, now + 2);
  assert.equal(readPause(deniedPair, now + 2), null);
  // A legacy/out-of-band probe result for a non-denied model only exempts it and never emits a recovery.
  const legacy = fs.mkdtempSync(path.join(tmp, 'trae-plan-legacy-'));
  noteFailure(legacy, denial, now, sol);
  const file = path.join(legacy, 'worker-health.json'), rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  rec.planQuota = { ...rec.planQuota, pausedUntil: now - 1, probingAt: now - 2 * minute, probeClaim: 'legacy-claim',
    probeModel: flash, startedAt: now - minute, lastProbeAt: now - minute };
  delete rec.planQuota.probeMayClear;
  fs.writeFileSync(file, JSON.stringify(rec));
  assert.equal(planProbeResult(legacy, flash, 'legacy-claim', true, now), true);
  const after = readPause(legacy, now);
  assert.ok(after, 'a legacy non-denied probe success cannot clear the pause');
  assert.equal(planAllowsModel(after, flash), true);
  assert.equal(planAllowsModel(after, sol), false);
  const [retry] = claimProbes(legacy, now, [sol, flash]);
  assert.equal(retry.model, sol);
  assert.equal(startPlanProbe(legacy, sol, retry.claim, now), true);
  assert.equal(planProbeResult(legacy, sol, retry.claim, true, now + 1), true);
  assert.equal(readPause(legacy, now + 1), null);
  assert.equal(failureKind(denial), 'plan-quota');
  console.log('ok   TRAE plan recovery probe fallback, denied-only clearing and legacy exemption');
}
finish(fail);
