#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Regression tests for route.mjs: browser quota isolation, and adversarial and defensive security reviews. The shared cases and rules are in helpers/route-scenarios-base.mjs. Run after any routing change:
//   node scripts/test/run-all.mjs --on devbox --files route-scenarios.mjs,route-models-scenarios.mjs,route-quota-scenarios.mjs,route-guards-scenarios.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseRouteJSON } from './helpers/route-fixture.mjs';
import { ROUTE, tmp, now, h, cl, acc, tt, tr, S, CODE, run, finish } from './helpers/route-scenarios-base.mjs';

let fail = 0;
// Company quota must never change a browser-ready personal pick, its approvals or browser launch flags.
{
  const SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra';
  const home = fs.mkdtempSync(path.join(tmp, 'browser-quota-'));
  const bucket = (depleted) => ({ used: depleted ? 100 : 20, limit: 100, remaining: depleted ? 0 : 80,
    depleted, resetsAt: now + h });
  try {
    for (const company of [[], [tt({ healthy: false, quotaOut: { resetsAt: now + h } })], [tt({ browser: false,desktop:false })]]) {
      for (const astraDepleted of [false, true]) {
        const personal = [acc('main', 20, 120), acc('fixture-b', 30, 100, [], { browser: true,desktop:true })];
        const trae = tr({ home, models: [SOL, ASTRA, 'deepseek-v4.1-flash'],
          quota: { daily: { [SOL]: bucket(true), [ASTRA]: bucket(astraDepleted) } } });
        S.browserQuota = { claude: cl(10, 120), codex: [...personal, ...company, trae] };
        S.browserQuotaBaseline = { ...S.browserQuota, codex: [...personal, ...company, { ...trae, quota: null }] };
        for (const cat of ['browser', 'ui-browser', 'computer-use']) {
          const args = [cat, ...(cat === 'computer-use' ? ['--apps', 'com.apple.Notes'] : ['--origins', 'example.com'])];
          const baseline = parseRouteJSON(run('browserQuotaBaseline', args)), routed = parseRouteJSON(run('browserQuota', args));
          if(company.some(a=>a.quotaOut)) {assert.equal(routed.kind,'blocked');assert.equal(baseline.kind,'blocked');assert.equal(routed.deferred,null);assert.equal(routed.pick?.account,'fixture-b');}
          assert.equal(routed.pick?.model, SOL); assert.equal(routed.pick?.account, 'fixture-b');
          assert.deepEqual(routed.pick, baseline.pick); assert.deepEqual(routed.needsUserOK, baseline.needsUserOK);
          assert.equal(routed.balance?.selected ?? false, false);
          assert.ok(!routed.why.some((s) => /bucket is depleted|background:|balanced to TRAE/.test(s)));
          const exhaustedArgs = [...args, '--failures', '20'];
          const exhausted = parseRouteJSON(run('browserQuota', exhaustedArgs));
          assert.ok(exhausted.pick);assert.ok(!exhausted.plan.reasons?.some(r=>r.code==='PREVIOUS_ATTEMPT_UNKNOWN'));assert.ok(exhausted.why.some(w=>/assumed first/.test(w)));
          assert.deepEqual(exhausted.needsUserOK, parseRouteJSON(run('browserQuotaBaseline', exhaustedArgs)).needsUserOK);
          const backgroundArgs = [...args, '--background'];
          const background = parseRouteJSON(run('browserQuota', backgroundArgs));
          const backgroundBaseline = parseRouteJSON(run('browserQuotaBaseline', backgroundArgs));
          assert.equal(background.kind,backgroundBaseline.kind);
          assert.deepEqual(background.needsUserOK,backgroundBaseline.needsUserOK);
        }
      }
    }
    console.log('ok   browser quota isolation: absent/out/unready TTADK, depleted Sol/Astra, personal approvals and background');
  } catch (e) { fail++; console.log(`FAIL browser quota isolation: ${e.stack}`); }
}
// Adversarial security review (user decision 2026-11-13, option A): no GPT on any account. Exact order: TTADK
// Kimi-K3 high -> DeepSeek-V4.1-Flash high on TTADK or TRAE -> Claude Opus behind the personal-quota gate; a second
// reviewer always comes from the other non-GPT family, and one-family-only asks the user (Claude second or one reviewer).
{
  const KIMI = 'kimi-k3', FLASH = 'deepseek-v4.1-flash';
  const out = { healthy: false, reason: 'its daily token quota is used up', quotaOut: { kind: 'daily', resetsAt: now + 10 * h } };
  const kimiTt = (extra = {}) => tt({ models: ['gpt-6.1-sol', KIMI, FLASH], ...extra });
  const dsTrae = (extra = {}) => tr({ models: ['gpt-6.1-sol', FLASH], modelIds: { 'gpt-6.1-sol': 'GPT-6.1-Sol', [FLASH]: 'DEEPSEEK-V4.1-FLASH' }, ...extra });
  S.advBoth = { claude: cl(10, 120), codex: [acc('main', 20, 120), kimiTt()] };
  S.advDsOnly = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt({ models: ['gpt-6.1-sol', FLASH] })] };
  S.advTtadkOut = { claude: cl(10, 120), codex: [acc('main', 20, 120), kimiTt(out), dsTrae()] };
  S.advSearch = { claude: cl(10, 120), codex: [acc('main', 20, 120), kimiTt({ search: true, searchLive: true })] };
  S.advMatrix = { claude: cl(10, 120), codex: [acc('main', 20, 120), kimiTt({ search: true, searchLive: true })] };
  // Kimi is named for TTADK only: a TRAE-listed Kimi must not jump ahead of DeepSeek.
  S.advTraeKimi = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), tr({ models: ['gpt-6.1-sol', KIMI, FLASH], modelIds: {} })] };
  S.advNone = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), tr()] };
  const o = (sc, args, env) => parseRouteJSON(run(sc, args, env));
  const pick = (sc, args) => { const r = o(sc, args); return r.deferred ? 'DEFER' : `${r.pick.vendor} ${r.pick?.model} ${r.pick?.effort} @${r.pick?.account ?? '-'}`; };
  const second = (sc, args) => { const s = o(sc, args).secondOpinion; return s ? `${s.model} ${s.effort} @${s.account}` : null; };
  const gated = (sc, args) => o(sc, args).needsUserOK.some((n) => /^personal quota:/.test(n));
  const secondAsk = (sc, args) => o(sc, args).needsUserOK.some((n) => /^adversarial second reviewer:/.test(n));
  const cases = [
    // TTADK Kimi-K3 first, DeepSeek second from the other family.
    [pick('advBoth', ['review-high', '--security']), 'codex kimi-k3 high @ttadk'],
    [second('advBoth', ['review-high', '--security']), `${FLASH} high @ttadk`],
    [pick('advBoth', ['review', '--security']), 'codex kimi-k3 high @ttadk'],
    [pick('advBoth', ['second-opinion', '--against', 'codex', '--security']), 'codex kimi-k3 high @ttadk'],
    // One failure moves to DeepSeek, the other family (Kimi) becomes the second reviewer.
    [pick('advBoth', ['review-high', '--security', '--failures', '1']), 'codex kimi-k3 xhigh @ttadk'],
    [second('advBoth', ['review-high', '--security', '--failures', '1']), `${FLASH} high @ttadk`],
    // The next failure falls to Claude Opus, never a GPT model, and asks for personal quota.
    [pick('advBoth', ['review-high', '--security', '--failures', '2']), 'codex kimi-k3 xhigh @ttadk'],
    [gated('advBoth', ['review-high', '--security', '--failures', '2']), false],
    // DeepSeek alone: it runs, the missing other family is surfaced as a question.
    [pick('advDsOnly', ['review-high', '--security']), `codex ${FLASH} high @ttadk`],
    [second('advDsOnly', ['review-high', '--security']), 'opus xhigh @undefined'],
    [gated('advDsOnly', ['review-high', '--security']), true],
    // TTADK out: DeepSeek on TRAE, still no GPT, still the single-family question.
    [pick('advTtadkOut', ['review-high', '--security']), `codex ${FLASH} high @trae`],
    [gated('advTtadkOut', ['review-high', '--security']), true],
    // Kimi on TRAE is not part of the approved order; DeepSeek takes it there.
    [pick('advTraeKimi', ['review-high', '--security']), `codex ${FLASH} high @trae`],
    // No company non-GPT model: Claude Opus, explicitly behind the personal-quota gate.
    [pick('advNone', ['review-high', '--security']), 'claude opus xhigh @-'],
    [gated('advNone', ['review-high', '--security']), true],
    // Other --security work keeps today's rule; --adversarial work is non-GPT too.
    [pick('advBoth', ['implement', '--impact', 'service', '--security']), 'codex gpt-6.1-sol high @ttadk'],
    [pick('advBoth', ['implement', '--impact', 'service', '--adversarial']), 'codex kimi-k3 high @ttadk'],
    [second('advBoth', ['implement', '--impact', 'service', '--adversarial']), null],
    // Company adversarial picks must fit the task. Neither approved company family generates or reads images, and a
    // TTADK account without its search proxy cannot research, so those use the Claude-only adversarial fallback.
    [pick('advBoth', ['image-gen', '--adversarial']), 'DEFER'],
    [pick('advBoth', ['image-read', '--adversarial']), 'claude opus high @-'],
    [pick('advBoth', ['research', '--adversarial']), 'claude opus high @-'],
    [pick('advBoth', ['claude-tools', '--adversarial']), 'claude opus high @-'],
    [gated('advBoth', ['image-read', '--adversarial']), true],
    // The same research task remains on company quota when the selected account really has search capability.
    [pick('advSearch', ['research', '--adversarial']), 'codex kimi-k3 high @ttadk'],
    [pick('advTtadkOut', ['research', '--adversarial']), `codex ${FLASH} high @trae`],
    // Background can use the company non-GPT lane; it never falls through to Claude.
    [pick('advBoth', ['review', '--security', '--background']), 'codex kimi-k3 high @ttadk'],
    [pick('advNone', ['review', '--security', '--background']), 'claude opus xhigh @-'],
    // Exact Astra reproductions: Kimi remains eligible in the background lane, while build-run retry excludes DeepSeek.
    [pick('advBoth', ['review', '--background', '--adversarial', '--author', 'codex', '--exclude-model', 'deepseek', '--impact', 'service']), 'codex kimi-k3 high @ttadk'],
    [pick('advBoth', ['build-run', '--adversarial', '--impact', 'release', '--failures', '1']), 'codex kimi-k3 xhigh @ttadk'],
    [gated('advBoth', ['build-run', '--adversarial', '--impact', 'release', '--failures', '1']), false],
  ];
  // Never a GPT pick or second reviewer anywhere in the adversarial lane.
  for (const sc of ['advBoth', 'advDsOnly', 'advTtadkOut', 'advTraeKimi', 'advNone']) {
    for (const args of [['review', '--security'], ['review-high', '--security'], ['second-opinion', '--against', 'codex', '--security'],
      ['review', '--adversarial'], ['image-gen', '--adversarial'], ['image-read', '--adversarial'], ['research', '--adversarial']]) {
      const r = o(sc, args);
      for (const p of [r.pick, r.secondOpinion].filter(Boolean)) cases.push([p.model.startsWith('gpt-'), false]);
    }
  }
  const bad = cases.map(([got, want], i) => (got === want ? null : `${i} (${JSON.stringify(got)} != ${JSON.stringify(want)})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} adversarial review   ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
  try {
    // Every route category under both policy flags and both dispatch modes. This stays synthetic and bounded:
    // 21 categories x 2 flags x 2 foreground/background modes = 84 decisions.
    const categories = ['lookup', 'extract', 'analysis', 'research', 'implement', 'implement-hard', 'ui-browser', 'debug',
      'review', 'review-high', 'design', 'docs', 'draft', 'build-run', 'browser', 'computer-use', 'claude-tools',
      'science', 'image-gen', 'image-read', 'second-opinion'];
    const tableCategories = execFileSync(process.execPath, [ROUTE, '--table'], { encoding: 'utf8' })
      .split('\n').filter((line) => /^\S/.test(line)).map((line) => line.trim().split(/\s+/)[0]);
    assert.deepEqual(categories, tableCategories, 'matrix category list must match route --table');
    const reviewCategories = new Set(['review', 'review-high', 'second-opinion']);
    const noCompanyAdversarial = new Set(['image-gen', 'image-read', 'claude-tools','browser','ui-browser','computer-use','implement-hard','debug','science','design']);
    const noCompanySecurity = new Set(['image-gen', 'claude-tools','computer-use']);
    let decisions = 0, companyExpected = 0;
    for (const category of categories) {
      for (const policyFlag of ['--adversarial', '--security']) {
        for (const dispatchFlags of [[], ['--background']]) {
          const args = [category, policyFlag, ...dispatchFlags];
          if (CODE.includes(category)) args.push('--impact', 'service');
          if (category === 'build-run') args.push('--impact', 'release');
          if (category === 'second-opinion') args.push('--against', 'codex');
          const routed = o('advMatrix', args);
          const isAdversarial = policyFlag === '--adversarial' || reviewCategories.has(category);
          if (isAdversarial && routed.pick) assert.ok(!routed.pick?.model.startsWith('gpt-'), `${args.join(' ')} picked GPT`);
          if (category === 'build-run' && routed.pick) assert.ok(!routed.pick?.model.startsWith('deepseek'), `${args.join(' ')} picked DeepSeek`);
          const companyEligible = isAdversarial ? !noCompanyAdversarial.has(category) : !noCompanySecurity.has(category);
          if (companyEligible) {
            companyExpected++;
            assert.ok(routed.pick && ['ttadk', 'trae'].includes(routed.pick?.account), `${args.join(' ')} missed eligible company model`);
          }
          decisions++;
        }
      }
    }
    assert.equal(decisions, categories.length * 4);
    const pinnedRetry = o('advMatrix', ['lookup', '--failures', '1']);
    assert.equal(Object.hasOwn(pinnedRetry.pick??{}, 'pinned'), false, 'internal balance pin leaked into public JSON pick');
    console.log(`ok   category policy matrix: ${categories.length} categories x 2 policy flags x 2 dispatch modes = ${decisions}; ${companyExpected} eligible-company assertions; no public pin metadata`);
  } catch (e) { fail++; console.log(`FAIL category policy matrix: ${e.stack}`); }
  // The route log carries the adversarial flag for the nightly review.
  try {
    const log = path.join(tmp, 'adv-route-log.jsonl');
    o('advBoth', ['review-high', '--security', '--project', 'p', '--name', 'adv-1'], { ROUTE_LOG: '1', ROUTE_LOG_FILE: log });
    const rec = parseRouteJSON(fs.readFileSync(log, 'utf8').trim());
    const ok = rec.adversarial === true && rec.security === true && rec.pick?.model === KIMI && rec.second.model === FLASH;
    if (!ok) fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} adversarial route log records flag, Kimi pick and DeepSeek second`);
  } catch (e) { fail++; console.log(`FAIL adversarial route log: ${e.message}`); }
}
// Defensive security confirmation (user ruling 2026-11-13): --defensive is valid only with --security on
// review/review-high/second-opinion. It keeps ordinary security routing (TRAE GPT excluded, TTADK GPT allowed)
// instead of the adversarial lane; without it, --security reviews stay adversarial. Invalid contexts are usage errors.
{
  const o = (sc, args, overrides) => parseRouteJSON(run(sc, args, overrides));
  const pick = (sc, args) => { const r = o(sc, args); return r.deferred ? 'DEFER' : `${r.pick.vendor} ${r.pick?.model} ${r.pick?.effort} @${r.pick?.account ?? '-'}`; };
  try {
    const tt = o('ttFresh', ['review-high', '--security', '--defensive']);
    assert.equal(pick('ttFresh', ['review-high', '--security', '--defensive']), 'codex gpt-6.1-sol xhigh @ttadk');
    assert.equal(tt.security, true); assert.equal(tt.defensive, true); assert.equal(tt.adversarial, false);
    assert.ok(!tt.allNotes.some((n) => /adversarial second reviewer/.test(n)));
    assert.ok(tt.allNotes.some((n) => /defensive confirmation \(--defensive\).*only the rule to hold and its acceptance conditions.*no bypass description/.test(n)));
    assert.ok(tt.allNotes.some((n) => /cyber-policy block.*do not retry that thread.*do not resend it to any GPT account.*--adversarial.*Kimi-K3 plus a DeepSeek-V4\.1-Flash second reviewer/.test(n)));
    assert.ok(tt.allNotes.some((n) => /whichever side reproduces it with an executable test/.test(n)));
    assert.ok(tt.why.join(' ').includes('defensive confirmation'));
    // Without --defensive the same row stays adversarial by default: no GPT, Claude behind the personal-quota gate.
    const defaultAdversarial = o('ttFresh', ['review-high', '--security']);
    assert.equal(defaultAdversarial.adversarial, true);
    assert.equal(pick('ttFresh', ['review-high', '--security']), 'claude opus xhigh @-');
    assert.ok(defaultAdversarial.needsUserOK.some((n) => /^personal quota:/.test(n)));
    // Defensive hard reviews still exclude TRAE GPT: with TTADK out, no eligible hard company model remains.
    const trae = o('ttOutTrae', ['review-high', '--security', '--defensive']);
    assert.equal(trae.adversarial, false); assert.equal(trae.tier, 'hard');
    assert.equal(pick('ttOutTrae', ['review-high', '--security', '--defensive']), 'codex gpt-6.1-sol xhigh @main');
    // Normal defensive reviews may still use the eligible non-GPT TRAE fallback, never its excluded GPT family.
    assert.equal(pick('ttOutTrae', ['review', '--security', '--defensive']), 'codex gpt-6.1-sol high @main');
    // review and second-opinion keep TTADK GPT on the ordinary security route.
    assert.equal(pick('ttFresh', ['review', '--security', '--defensive']), 'codex gpt-6.1-sol high @ttadk');
    assert.equal(pick('ttFresh', ['second-opinion', '--against', 'claude', '--security', '--defensive']), 'codex gpt-6.1-sol high @ttadk');
    // Other --security work is unchanged, and --adversarial work is untouched.
    assert.equal(pick('ttFresh', ['implement', '--impact', 'service', '--security']), 'codex gpt-6.1-sol high @ttadk');
    assert.equal(o('advBoth', ['review-high', '--security', '--defensive']).pick?.model, 'gpt-6.1-sol');
    console.log('ok   defensive security confirmation: non-adversarial routing, TRAE GPT excluded, notes and adversarial default preserved');
  } catch (e) { fail++; console.log(`FAIL defensive security confirmation: ${e.stack}`); }
  // The route log carries the flag for the nightly review.
  try {
    const log = path.join(tmp, 'def-route-log.jsonl');
    o('ttFresh', ['review-high', '--security', '--defensive', '--project', 'p', '--name', 'def-1'], { ROUTE_LOG: '1', ROUTE_LOG_FILE: log });
    const rec = parseRouteJSON(fs.readFileSync(log, 'utf8').trim());
    const ok = rec.defensive === true && rec.security === true && rec.adversarial === false && rec.pick?.model === 'gpt-6.1-sol';
    if (!ok) fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} defensive route log records the flag, TTADK GPT and no adversarial lane`);
  } catch (e) { fail++; console.log(`FAIL defensive route log: ${e.message}`); }
}
// C-20261204-hard-company-sol replaces BC-172's hard personal Astra precedence.
{
  try {
    const home=fs.mkdtempSync(path.join(tmp,'bc172-'));
    const ASTRA='gpt-6-astra',personalAstra='gpt-6.2-astra',SOL='gpt-6.1-sol',ttSol='gpt-6.2-sol';
    const daily={[ASTRA]:{used:58,limit:58,remaining:0,depleted:true,resetsAt:now+6*h}};
    const solReady={t:now,state:'ready',position:0};
    fs.writeFileSync(path.join(home,'lane-state.json'),JSON.stringify({[ASTRA]:{t:now,state:'queued',position:501,drainPerMin:0},[SOL]:solReady}));
    S.bc172={claude:cl(10,120),codex:[acc('main',20,120,[],{models:[personalAstra,ttSol]}),
      tt({models:[ttSol]}),tr({home,models:[SOL,ASTRA],modelIds:{[SOL]:SOL,[ASTRA]:ASTRA},quota:{daily}})]};
    const enabled={PERSONAL_FALLBACK_FILE:path.join(path.dirname(ROUTE),'../references/personal-fallback.json')};
    const hard=parseRouteJSON(run('bc172',['implement-hard','--dry'],enabled));
    assert.equal(hard.pick.account,'trae');assert.equal(hard.pick.model,SOL);assert.equal(hard.pick.effort,'xhigh');
    assert.deepEqual(hard.needsUserOK,[]);
    assert.match(hard.why.join('\n'),/task estimate.*chosen lane: company.*start now/);
    assert.match(hard.why.join('\n'),/alternatives:.*gpt-6-astra@trae stalled.*gpt-6.2-sol@ttadk start now/);
    assert.equal(parseRouteJSON(run('bc172',['implement','--dry'],enabled)).pick.account,'trae');
    assert.equal(parseRouteJSON(run('bc172',['implement-hard','--dry'])).pick.account,'trae','disabled fallback policy keeps the eligible company choice');
    daily[ASTRA]={...daily[ASTRA],used:20,remaining:38,depleted:false};
    S.bc172.codex.at(-1).quota.daily=daily;
    fs.writeFileSync(path.join(home,'lane-state.json'),JSON.stringify({[ASTRA]:{t:now,state:'ready',position:0,drainPerMin:1},[SOL]:solReady}));
    assert.equal(parseRouteJSON(run('bc172',['implement-hard','--dry'],enabled)).pick.model,ASTRA,'ready company Astra wins');
    S.bc172.codex.at(-1).models=[SOL];S.bc172.codex.at(-1).modelIds={[SOL]:SOL};
    assert.equal(parseRouteJSON(run('bc172',['implement-hard','--dry'],enabled)).pick.account,'trae','eligible TRAE Sol remains ahead of TTADK');
    console.log('ok   C-20261204-hard-company-sol: company Astra then company Sol, unchanged normal routing and task/start-wait wording');
  } catch(e) {fail++;console.log(`FAIL hard company Sol: ${e.stack}`);}
}
finish(fail);
