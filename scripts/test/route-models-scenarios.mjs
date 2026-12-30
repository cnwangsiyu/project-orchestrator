#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Regression tests for route.mjs: fallback models, task-duration rules, unavailable models, recovery probes and the company Sol order. The shared cases and rules are in helpers/route-scenarios-base.mjs. Run after any routing change:
//   node scripts/test/run-all.mjs --on devbox --files route-scenarios.mjs,route-models-scenarios.mjs,route-quota-scenarios.mjs,route-guards-scenarios.mjs
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseRouteJSON } from './helpers/route-fixture.mjs';
import { loadDigest } from '../lib/global-rules.mjs';
import { ROUTE, tmp, now, h, cl, acc, tt, tr, S, CODE, run, expectationChanges, finish } from './helpers/route-scenarios-base.mjs';

let fail = 0;
// Fallback models on the company account (user, 2026-11-10: "gpt 不可用/失败也按照评测结果做一下路由"): per-family
// TRAE pauses; GPT out → DeepSeek-V4.1-Flash → Gemini-3.1-Pro → Claude; with GPT up, a different
// family between Sol xhigh and Sol max; fallback-written service code gets a review by another family.
{
  const { noteFailure, noteSuccess, readPause, readPoolPauses, poolOf } = await import('../lib/trae-health.mjs');
  const ids = ['gpt-6.1-sol', 'gpt-6-astra', 'deepseek-v4.1-flash', 'gemini-3.1-pro-preview', 'deepseek-v4-pro', 'seed-evolving'];
  const full = (home) => tr({ home, models: ids, modelIds: Object.fromEntries(ids.map((i) => [i, i.toUpperCase()])) });
  const out = { healthy: false, reason: 'its daily token quota is used up', quotaOut: { kind: 'daily', resetsAt: now + 10 * h } };
  const okHome = fs.mkdtempSync(path.join(tmp, 'trae-ok-')), gptHome = fs.mkdtempSync(path.join(tmp, 'trae-gpt-')), allHome = fs.mkdtempSync(path.join(tmp, 'trae-all-'));
  // TRAE dropped Gemini (2026-11-13): this fixture mirrors the live list; Seed-Evolving is the only vision row.
  const idsNoGem = ['gpt-6.1-sol', 'gpt-6-astra', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'seed-evolving'];
  const noGem = (home) => tr({ home, models: idsNoGem, modelIds: Object.fromEntries(idsNoGem.map((i) => [i, i.toUpperCase()])) });
  const noGemHome = fs.mkdtempSync(path.join(tmp, 'trae-nogem-')), mpHome = fs.mkdtempSync(path.join(tmp, 'trae-mp-'));
  // One model-unavailable failure pauses Flash only; Pro remains listed but is not an eligible fallback.
  noteFailure(mpHome, '-32600: model `deepseek-v4.1-flash` is unavailable because its metadata could not be resolved', Date.now(), 'deepseek-v4.1-flash');
  const t = Date.now(), R = 'stream disconnected: Model access temporarily restricted. (983)';
  const gptPause = noteFailure(gptHome, R, t, 'GPT-6.1-Sol');
  const reset = new Date(t); reset.setUTCHours(24, 0, 0, 0);
  for (const mm of ['GPT-6.1-Sol', 'DeepSeek-V4.1-Flash', 'Gemini-3.1-Pro-Preview', 'DeepSeek-V4-Pro', 'Seed-Evolving']) noteFailure(allHome, R, t, mm);
  S.traeFull = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), full(okHome)] };
  S.traeGptOut = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), full(gptHome)] };
  S.traeAllOut = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), full(allHome)] };
  S.traeNoGem = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), noGem(noGemHome)] };
  S.traeNoGemPaused = { claude: cl(10, 120), codex: [acc('main', 20, 120), tt(out), noGem(mpHome)] };
  const o = (sc, args) => parseRouteJSON(run(sc, args));
  const pk = (sc, args) => { const r = o(sc,args);if(args.includes('--failures')) {assert.ok(!r.plan.reasons?.some(p=>p.code==='PREVIOUS_ATTEMPT_UNKNOWN'));return 'RETRY';} return r.deferred ? 'DEFER' : `${r.pick?.model} ${r.pick?.effort} @${r.pick?.account}`; };
  const hasNote = (sc, args, re) => o(sc, args).allNotes.some((n) => re.test(n));
  const personal = (sc, args) => o(sc, args).needsUserOK.some((n) => /^personal quota:/.test(n));
  // trae-health: a restriction on one family pauses that family only; a success elsewhere leaves it paused; auth pauses all.
  const hh = fs.mkdtempSync(path.join(tmp, 'trae-h-'));
  noteFailure(hh, R, t, 'GPT-6.1-Sol'); noteSuccess(hh, 'DeepSeek-V4.1-Flash');
  const gptStill = !!readPoolPauses(hh).gpt, acctFree = readPause(hh) === null;
  noteSuccess(hh, 'GPT-6.1-Sol'); const gptCleared = !readPoolPauses(hh).gpt;
  const ah = fs.mkdtempSync(path.join(tmp, 'trae-ha-')); noteFailure(ah, '401 Unauthorized', t, 'DeepSeek-V4.1-Flash');
  const cases = [
    [poolOf('Gemini-3.1-Pro-Preview'), 'gemini'], [poolOf('gpt-6.1-sol'), 'gpt'], [poolOf(null), null],
    [gptStill, true], [acctFree, true], [gptCleared, false], [!!readPause(ah), true],
    [gptPause?.pausedUntil, reset.getTime()], [gptPause?.restricted, true],
    [/vendor's policy until 08:00 China time \(00:00 UTC\); probed then/.test(gptPause?.reason), true],
    // Hard work (a code retry) is Sol/Astra only: Sol notches, then Astra, then personal Claude. No fallback family.
    [pk('traeFull', ['implement']), 'gpt-6.1-sol high @trae'],
    [pk('traeFull', ['implement', '--failures', '2']), 'RETRY'],
    [pk('traeFull', ['implement', '--failures', '3']), 'RETRY'],
    [pk('traeFull', ['implement', '--failures', '4']), 'RETRY'],
    // GPT-6-Astra on the company account after Sol max (live test 2026-11-13): company quota, no OK.
    [pk('traeFull', ['implement', '--failures', '5']), 'RETRY'],
    [pk('traeFull', ['implement', '--failures', '6']), 'RETRY'],
    [o('traeFull', ['implement', '--failures', '5']).needsUserOK.some((n) => /Astra/.test(n)), false],
    [o('traeFull', ['implement', '--failures', '3']).blocked, false],
    // A ChatGPT-account Astra still asks first (5x Sol usage).
    [o('ttFresh', ['science', '--impact', 'service', '--failures', '2']).blocked, false],
    // A light lookup starts on TRAE's light list (DeepSeek) and escalates to Sol; the third retry is Sol xhigh.
    [pk('traeFull', ['lookup', '--failures', '3']), 'RETRY'],
    // A paused TRAE GPT pool leaves ready main Sol ahead of the company Flash downgrade.
    [pk('traeGptOut', ['implement']), 'gpt-6.1-sol high @main'],
    [pk('traeGptOut', ['implement', '--failures', '1']), 'RETRY'],
    [pk('traeGptOut', ['implement', '--failures', '2']), 'RETRY'],
    [pk('traeGptOut', ['implement', '--failures', '3']), 'RETRY'],
    [personal('traeGptOut', ['implement']), false],
    [pk('traeGptOut', ['image-read']), 'seed-evolving medium @trae'],
    [pk('traeGptOut', ['lookup']), 'deepseek-v4.1-flash high @trae'],
    [o('traeGptOut', ['lookup']).pick?.command.includes('--model DEEPSEEK-V4.1-FLASH '), true],
    // The same through --exclude-model (an infrastructure miss on one task).
    [pk('traeFull', ['implement', '--exclude-model', 'gpt']), 'gpt-6.1-sol high @main'],
    [pk('traeFull', ['implement', '--exclude-model', 'gpt,deepseek-v4.1-flash']), 'gpt-6.1-sol high @main'],
    // With Gemini gone from TRAE (2026-11-13), Seed-Evolving is the image reader only: image-read falls back to it,
    // implement never picks it; a model-unavailable pause drops only that model, its family-mate keeps routing.
    [pk('traeNoGem', ['image-read', '--exclude-model', 'gpt']), 'seed-evolving medium @trae'],
    [pk('traeNoGem', ['implement', '--exclude-model', 'gpt']), 'gpt-6.1-sol high @main'],
    [pk('traeNoGemPaused', ['implement', '--exclude-model', 'gpt']), 'gpt-6.1-sol high @main'],
    [pk('traeNoGemPaused', ['implement']), 'gpt-6.1-sol high @trae'],
    // The task flag uses that same exclusion path, scoped to TRAE, with the normal fallback ladder and gates.
    // Security reviews are adversarial by default: DeepSeek-V4.1-Flash is the only company non-GPT model here.
    [pk('traeFull', ['review-high', '--security']), 'deepseek-v4.1-flash high @trae'],
    [pk('traeFull', ['implement', '--impact', 'service', '--security']), 'deepseek-v4.1-flash high @trae'],
    [pk('traeFull', ['implement', '--security', '--failures', '1']), 'RETRY'],
    [pk('traeFull', ['implement', '--security', '--exclude-model', 'deepseek']), 'gpt-6.1-sol high @main'],
    [personal('traeFull', ['implement', '--security']), false],
    [o('traeFull', ['review-high', '--security']).security, true],
    [o('traeFull', ['review-high']).security, false],
    [o('traeFull', ['review-high', '--security']).why.some((n) => /adversarial: no GPT model on any account.*Kimi-K3, DeepSeek/.test(n)), true],
    [o('ttAndTrae', ['review-high', '--security']).why.some((n) => /security task:/.test(n)), false],
    [hasNote('traeFull', ['implement', '--security'], /no review/), true],
    [hasNote('traeFull', ['review-high', '--security'], /describe defensive intent and ask for findings with impact and fix; avoid requesting step-by-step exploit code/), true],
    [hasNote('fresh', ['review-high'], /describe defensive intent/), false],
    // Fallback-written service code gets a review that keeps its family off the reviewer seat.
    [hasNote('traeGptOut', ['implement', '--impact', 'service'], /route\.mjs review --author codex --exclude-model deepseek/), false],
    [hasNote('traeGptOut', ['implement', '--impact', 'throwaway'], /review required/), false],
    [pk('traeGptOut', ['review', '--author', 'codex', '--exclude-model', 'deepseek']), 'sonnet high @undefined'],
    // A second free reviewer on TRAE comes from another family, not a fresh Sol.
    [o('traeFull', ['review', '--author', 'codex']).secondOpinion?.model, undefined],
    [hasNote('traeGptOut', ['review', '--author', 'codex'], /independent other-family GPT\/Claude reviewer/), false],
    // A hard review (review-high) has no fallback family: with GPT paused on TRAE it drops to Claude behind the gate.
    [hasNote('traeGptOut', ['review-high'], /independent other-family GPT\/Claude reviewer/), false],
    [hasNote('traeGptOut', ['build-run'], /health thresholds.*rollback triggers.*stronger-model judgment/), true],
    [hasNote('traeGptOut', ['analysis'], /default headless Playwright MCP is for public\/local pages only.*Missing login means BLOCKED/), false],
    [hasNote('traeFull', ['implement', '--exclude-model', 'gpt,deepseek'], /Gemini-3\.1-Pro ran past 40 minutes/), false],
    [hasNote('traeGptOut', ['implement'], /can't see images/), false], [hasNote('traeGptOut', ['image-read'], /can't see images/), false],
    // Every family out: personal quota, behind the user's OK.
    [o('traeAllOut', ['implement']).kind, 'blocked'],
  ];
  const bad = cases.map(([got, want,label], i) => (got === want ? null : `${i} ${label??''} (${got})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} fallback models     ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
  // A Codex author's review must use eligible company fallbacks before personal quota, even when Claude is over
  // budget. Seed remains listed when all eligible review families are excluded: an account alone isn't capacity.
  S.traeReviewFull = { ...S.traeFull, claude: cl(93, 30) };
  S.traeReviewGptOut = { ...S.traeGptOut, claude: cl(93, 30) };
  S.traeReviewChatOut = { ...S.traeReviewFull, codex: [acc('main', 99, 120), ...S.traeFull.codex.slice(1)] };
  for (const [args, claudePick] of [
    [['review', '--author', 'codex'], 'sonnet high @undefined'],
    [['review-high', '--author', 'codex'], 'opus medium @undefined'],
    [['second-opinion', '--against', 'codex'], 'opus high @undefined'],
  ]) {
    const personalPick = claudePick;
    // This legacy helper explicitly classifies security cases as D and review-high as B.
    // Codex authors therefore receive the standing Opus-medium grant in those cases.
    const advPick = 'opus medium @undefined';
    // Optional normal reviews keep the fallback ladder and their quota gates.
    const hardRow = args[0] === 'review-high';
    for (const [sc, flags, priorWant, priorGate] of [
      ['traeReviewFull', ['--security', '--exclude-model', 'deepseek', '--dry'], advPick, true],
      ['traeFull', ['--security', '--exclude-model', 'deepseek'], advPick, true],
      ['traeReviewGptOut', ['--exclude-model', 'deepseek'], hardRow ? claudePick : 'gpt-6.1-sol high @main', hardRow],
      ['traeReviewFull', ['--exclude-model', 'gpt,deepseek'], hardRow ? 'opus xhigh @undefined' : 'gpt-6.1-sol high @main', hardRow],
      // High-stakes reviews exclude DeepSeek; normal reviews keep Gemini then Claude, hard reviews are Sol/Astra only.
      ['traeReviewGptOut', [], hardRow ? claudePick : 'deepseek-v4.1-flash high @trae', hardRow],
      ['traeFull', ['--security', '--failures', '2'], advPick, true], // the adversarial ladder is DeepSeek → Claude
      ['traeReviewFull', ['--security', '--exclude-model', 'deepseek,gemini'], advPick, true],
      ['traeReviewFull', ['--security', '--exclude-model', 'deepseek,gemini', '--urgent'], advPick, false],
      ['traeReviewGptOut', ['--exclude-model', 'deepseek,gemini'], personalPick, true],
      ['traeReviewGptOut', ['--exclude-model', 'deepseek,gemini', '--urgent'], personalPick, false],
      ['traeReviewFull', ['--exclude-model', 'gpt,deepseek,gemini'], claudePick, true],
      ['traeReviewChatOut', ['--security', '--exclude-model', 'deepseek,gemini'], advPick, true],
      ['traeReviewFull', [], 'gpt-6.1-sol xhigh @trae', false],
      ['traeFull', [], args[0] === 'review' ? 'gpt-6.1-sol xhigh @trae' : claudePick, false],
      ['ttFresh', ['--security', '--exclude-model', 'deepseek'], advPick, true],
    ]) {
      const routeArgs = [...args, ...flags];
      let want=priorWant,gate=priorGate;
      if(flags.includes('--failures')) {want='DEFER';gate=false;}
      else if(!flags.length&&['traeReviewFull','traeFull'].includes(sc)) {want=hardRow?claudePick:'deepseek-v4.1-flash high @trae';gate=hardRow;}
      else if(flags.includes('--urgent')&&want.includes('@undefined')) gate=true;
      if(want==='gpt-6.1-sol high @main') {want=args[0]==='second-opinion'?'opus high @undefined':'sonnet high @undefined';gate=true;}
      if(!flags.includes('--failures')&&(hardRow||flags.includes('--security'))) {
        want='opus medium @undefined';
        // Opus is approved. A separate personal GPT second still asks when company GPT is unavailable.
        const excludesGPT=flags.includes('--exclude-model')&&flags[flags.indexOf('--exclude-model')+1].split(',').includes('gpt');
        gate=hardRow&&!flags.includes('--security')&&(sc==='traeReviewGptOut'||excludesGPT);
      }
      if(want!==priorWant||gate!==priorGate) expectationChanges.push({scenario:sc,args:routeArgs,old:priorWant,next:want,oldGate:priorGate,gate,reason:'V08/V10/V16: scoped consent, real actual floor and routine single independent reviewer'});
      const result = o(sc, routeArgs);
      const got = result.deferred ? 'DEFER' : `${result.pick?.model} ${result.pick?.effort} @${result.pick?.account}`;
      const gotGate = result.needsUserOK.some((n) => /^personal quota:/.test(n));
      const checkFreeSecond=false;
      const freeSecond=args[0]!=='review'||flags.includes('--security')||result.secondOpinion===null;
      const ok=got===want&&gotGate===gate&&freeSecond;
      if (!ok) fail++;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${sc.padEnd(19)} ${routeArgs.join(' ')} (review pick/gate) ${ok ? `${got}, personal quota: ${gotGate}` : `want "${want}" / ${gate}, got "${got}" / ${gotGate}${checkFreeSecond && !freeSecond ? ' (extra reviewer must stay on the eligible company family)' : ''}`}`);
    }
  }
}
// Task-duration retro: brief amendments, model fit and build/device advice without new required flags.
{
  const o = (sc, args) => parseRouteJSON(run(sc, args));
  const hasNote = (r, re) => r.allNotes.some((n) => re.test(n));
  const cases = [];
  for (const cat of CODE) for (const failures of [0, 1, 2]) {
    cases.push([hasNote(o('traeFull', [cat, '--failures', String(failures)]), /if the last miss was spec\/process, amend the brief's acceptance first/), failures >= 1]);
  }
  cases.push([hasNote(o('traeFull', ['analysis', '--failures', '1']), /last miss was spec\/process/), false]);
  for (const cat of ['implement', 'implement-hard', 'debug']) {
    cases.push([hasNote(o('traeGptOut', [cat]), /DeepSeek: read-only analysis and simple edits only; not full-package builds, auth\/storage reviews or acceptance.*--exclude-model deepseek/), false, `${cat}: limits only for selected/listed DeepSeek`]);
  }
  // Adversarial --security reviews are the approved DeepSeek exception; the non-adversarial sensitive rows keep it out.
  for (const args of [['build-run'], ['review-high'], ['review', '--impact', 'release'], ['review', '--stakes', 'high']]) {
    for (const sc of ['traeFull', 'traeGptOut', 'traeNoGem']) for (const failures of [0, 1, 2, 3, 4, 5, 6]) {
      const r = o(sc, [...args, '--failures', String(failures)]);
      cases.push([r.pick?.model.startsWith('deepseek') ?? false, false,`${sc}/${args.join(' ')}/${failures}/primary`], [r.secondOpinion?.model.startsWith('deepseek') ?? false, false,`${sc}/${args.join(' ')}/${failures}/second`]);
    }
    // With GPT excluded and Gemini absent, DeepSeek cannot bypass the personal-quota approval gate.
    const r = o('traeNoGem', [...args, '--exclude-model', 'gpt']);
    cases.push([r.needsUserOK.some((n) => /^personal quota:/.test(n)), true]);
  }
  for (const cat of ['analysis', 'review', 'implement']) cases.push([o('traeGptOut', [cat]).pick?.model, 'gpt-6.1-sol']);
  for (const cat of ['build-run', 'ui-browser', 'computer-use']) {
    const r = o('ttFresh', [cat]);
    cases.push([hasNote(r, /guarded executor.*continuous idle evidence.*every orchestrator's release/), true],
      [hasNote(r, /at most 3 concurrent heavy builds unless the ledger sets N otherwise/), false],
      [hasNote(r, /at most 2 h, then return the device and report.*device connected and unlocked/), true],
      [hasNote(r, /iphone8, iphone11 and s21.*Allow\/Authorize\/Trust\/OK.*no per-prompt approval or button whitelist/), false],
      [/personal iPhone 15 Pro Max \(`policy=never`\).*device not registered in `res`/.test(loadDigest().worker), true],
      [hasNote(r, /Codex refuses an allowed device prompt.*re-route that step to Claude instead of asking the user to tap it/), true]);
  }
  const leased = o('ttFresh', ['lookup', '--device-lease']);
  cases.push([hasNote(leased, /iphone8, iphone11 and s21.*camera, microphone, photos, notifications, local network, tracking, developer trust, USB debugging and install confirmations/), false],
    [hasNote(leased, /Take\/return through res.*lease <=2 h.*never enter personal-account credentials, passwords or verification codes.*no purchases/), true]);
  const ordinary = o('ttFresh', ['lookup']);
  cases.push([hasNote(ordinary, /^registered shared test phones iphone8/), false]);
  cases.push([hasNote(o('traeFull', ['implement', '--impact', 'release']), /route\.mjs review-high --review-class A/), true]);
  const bad = cases.map(([got, want,label], i) => (got === want ? null : `${i} ${label??''} (${got})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} task-duration rules ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// A model TRAE no longer resolves pauses only that model for 6 h (2026-11-13, after TRAE dropped Gemini): its
// family-mates keep routing, the account and family never pause, and no probe is needed — the next launch tries again.
{
  const { failureKind, pauseDecision, noteFailure, noteSuccess, readModelPauses, readPoolPauses, readPause } = await import('../lib/trae-health.mjs');
  const t0 = Date.parse('2026-11-13T08:00:00Z'), H = 3600000, m = 60000;
  const e1 = '-32600: model `gemini-3.1-pro-preview` is unavailable because its metadata could not be resolved';
  const e2 = 'model `gpt-does-not-exist` is unavailable because its metadata could not be resolved (code -32600)';
  const home = fs.mkdtempSync(path.join(tmp, 'trae-unavail-'));
  const p = noteFailure(home, e1, t0, 'gemini-3.1-pro-preview');
  const live = readModelPauses(home, t0 + 6 * H - 1), expired = readModelPauses(home, t0 + 6 * H + 1);
  const pools = readPoolPauses(home, t0 + m), acct = readPause(home, t0 + m);
  noteFailure(home, e1, t0 + m, 'gemini-3.1-pro-preview');
  const one = Object.keys(readModelPauses(home, t0 + 2 * m)).length;
  const sh = fs.mkdtempSync(path.join(tmp, 'trae-unavail-s-'));
  noteFailure(sh, e2, t0, 'gpt-does-not-exist'); noteSuccess(sh, 'gpt-does-not-exist');
  const cleared = Object.keys(readModelPauses(sh, t0 + m)).length;
  const cases = [
    [failureKind(e1), 'unavailable'], [failureKind(e2), 'unavailable'],
    [failureKind('request queue size is exceed'), 'transient'], [failureKind('401 Unauthorized'), 'auth'], [failureKind('403 Forbidden: quota exceeded'), 'hard'],
    [pauseDecision([{ t: t0, why: e1 }], t0 + m), null], [pauseDecision([{ t: t0, why: e1 }, { t: t0 + m, why: e1 }], t0 + 2 * m), null],
    [p?.modelPause, true], [p?.model, 'gemini-3.1-pro-preview'], [p?.pool, 'gemini'], [p?.pausedUntil, t0 + 6 * H],
    [/model unavailable; paused 6 h/.test(p?.reason), true],
    [Object.keys(live).join(), 'gemini-3.1-pro-preview'], [Object.keys(expired).length, 0],
    [Object.keys(pools).length, 0], [acct, null], [one, 1], [cleared, 1],
  ];
  const bad = cases.map(([got, want,label], i) => (got === want ? null : `${i} ${label??''} (${got})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} model unavailable   ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// Recovery probes (user, 2026-11-12): vendor restrictions wait for the next UTC midnight, including failed probes;
// other hard failures keep 30-minute probes. A family stays out until a probe succeeds; transient pauses just end.
{
  const { noteFailure, readPoolPauses, claimProbes, probeResult } = await import('../lib/trae-health.mjs');
  const t0 = Date.parse('2026-11-12T12:00:00Z'), midnight = Date.parse('2026-11-13T00:00:00Z'), day = 86400000,
    m = 60000, R = 'Model access temporarily restricted. (983)', hard = '403 Forbidden: quota exceeded', q = 'request queue size is exceed';
  const home = fs.mkdtempSync(path.join(tmp, 'trae-probe-'));
  const p1 = noteFailure(home, R, t0, 'GPT-6.1-Sol');
  const during = Object.keys(readPoolPauses(home, t0 + 31 * m)), early = claimProbes(home, t0 + 31 * m);
  const before = claimProbes(home, midnight - 1), after = readPoolPauses(home, midnight);
  const due = claimProbes(home, midnight), again = claimProbes(home, midnight + m), stale = claimProbes(home, midnight + 11 * m);
  // The persisted restriction schedule survives a probe that reports a different failure.
  probeResult(home, 'GPT-6.1-Sol', false, 'probe timed out', midnight + 12 * m,stale[0]?.claim);
  const failed = readPoolPauses(home, midnight + 13 * m).gpt;
  const failedEarly = claimProbes(home, midnight + day - 1), nextDue = claimProbes(home, midnight + day);
  probeResult(home, 'GPT-6.1-Sol', true, '', midnight + day + m,nextDue[0]?.claim);
  const back = Object.keys(readPoolPauses(home, midnight + day + m));
  const hh = fs.mkdtempSync(path.join(tmp, 'trae-probe-hard-'));
  const hp = noteFailure(hh, hard, t0, 'GPT-6.1-Sol');
  const hardEarly = claimProbes(hh, t0 + 29 * m), hardDue = claimProbes(hh, t0 + 30 * m);
  probeResult(hh, 'GPT-6.1-Sol', false, hard, t0 + 31 * m,hardDue[0]?.claim);
  const hardFailed = readPoolPauses(hh, t0 + 32 * m).gpt, hardRetry = claimProbes(hh, t0 + 61 * m);
  // A restriction reported by a probe also switches a previously ordinary hard pause to the vendor reset.
  probeResult(hh, 'GPT-6.1-Sol', false, R, t0 + 62 * m,hardRetry[0]?.claim);
  const newlyRestricted = readPoolPauses(hh, t0 + 63 * m).gpt;
  const th = fs.mkdtempSync(path.join(tmp, 'trae-probe-q-'));
  noteFailure(th, q, t0, 'GPT-6.1-Sol'); noteFailure(th, q, t0 + m, 'GPT-6.1-Sol');
  const qDuring = Object.keys(readPoolPauses(th, t0 + 3 * m)), qAfter = Object.keys(readPoolPauses(th, t0 + 10 * m)), qProbe = claimProbes(th, t0 + 10 * m);
  // A restriction replaces a short pause even when it arrives while that pause is active.
  noteFailure(th, hard, t0 + 11 * m, 'GPT-6.1-Sol');
  const upgraded = noteFailure(th, R, t0 + 12 * m, 'GPT-6.1-Sol');
  // A pre-change restriction record is recognized when its probe fails, even without the new marker.
  const legacyHome = fs.mkdtempSync(path.join(tmp, 'trae-probe-legacy-'));
  fs.writeFileSync(path.join(legacyHome, 'worker-health.json'), JSON.stringify({ failures: [], pools: {
    gpt: { failures: [], kind: 'hard', model: 'GPT-6.1-Sol', pausedUntil: t0 + 30 * m, reason: R + ' (paused 30 min, then probed)' },
  } }));
  probeResult(legacyHome, 'GPT-6.1-Sol', false, 'probe timed out', midnight + m,claimProbes(legacyHome,midnight)[0]?.claim);
  const legacyFailed = readPoolPauses(legacyHome, midnight + 2 * m).gpt;
  const cases = [[p1?.pausedUntil, midnight], [p1?.restricted, true], [during.join(), 'gpt'], [early.length, 0],
    [before.length, 0], [Object.keys(after).join(), 'gpt'], [/awaiting a recovery probe/.test(after.gpt?.reason), true],
    [JSON.stringify(due.map(({pool,model})=>({pool,model}))), JSON.stringify([{ pool: 'gpt', model: 'GPT-6.1-Sol' }])], [again.length, 0], [stale.length, 1],
    [failed?.pausedUntil, midnight + day], [failed?.restricted, true], [failedEarly.length, 0], [nextDue.length, 1], [back.length, 0],
    [hp?.pausedUntil, t0 + 30 * m], [hardEarly.length, 0], [hardDue.length, 1], [hardFailed?.pausedUntil, t0 + 61 * m],
    [hardFailed?.restricted, false], [hardRetry.length, 1], [newlyRestricted?.pausedUntil, midnight], [newlyRestricted?.restricted, true],
    [qDuring.join(), 'gpt'], [qAfter.length, 0], [qProbe.length, 0], [upgraded?.pausedUntil, midnight],
    [legacyFailed?.pausedUntil, midnight + day], [legacyFailed?.restricted, true]];
  // Strict UTC boundaries and both restriction match forms; no two-minute grace period rounds back or skips a reset.
  for (const [t, message, want] of [
    [midnight - 2 * m, R, midnight], [midnight - m, 'ACCESS RESTRICTED', midnight],
    [midnight - 1, 'vendor error code 983', midnight], [midnight, R, midnight + day], [midnight + 1, R, midnight + day],
  ]) {
    const boundaryHome = fs.mkdtempSync(path.join(tmp, 'trae-probe-boundary-'));
    const p = noteFailure(boundaryHome, message, t, 'GPT-6.1-Sol');
    cases.push([p?.pausedUntil, want], [p?.pausedUntil > t, true], [claimProbes(boundaryHome, want - 1).length, 0],
      [claimProbes(boundaryHome, want).length, 1]);
  }
  const bad = cases.map(([got, want,label], i) => (got === want ? null : `${i} ${label??''} (${got})`)).filter((i) => i !== null);
  if (bad.length) fail++;
  console.log(`${bad.length ? 'FAIL' : 'ok  '} recovery probes     ${cases.length} cases${bad.length ? ` — failing #${bad.join(', #')}` : ''}`);
}
// C-20261201-25: a fresh strong TRAE bucket can replace a ready personal pick.
{
  try {
    const SOL = 'gpt-6.2-sol', FALLBACK_SOL = 'gpt-6.1-sol', ASTRA = 'gpt-6-astra', personalAstra = 'gpt-6.2-astra';
    const home = fs.mkdtempSync(path.join(tmp, 'trae-strong-first-'));
    const bucket = (used, limit) => ({ used, limit, remaining: limit - used, depleted: used === limit, resetsAt: now + 6 * h });
    const daily = { [SOL]: bucket(20, 80), [FALLBACK_SOL]: bucket(1, 80), [ASTRA]: bucket(1, 58) };
    const trae = tr({ home, models: [SOL, FALLBACK_SOL, ASTRA, 'gpt-5.6-terra'], quota: { daily }, load: {
      [SOL]: { percent: 150, t: now }, [FALLBACK_SOL]: { percent:150,t:now }, 'gpt-5.6-terra': { percent: 30, t: now },
    } });
    const main = acc('main', 20, 120, [], { models: [SOL, personalAstra] });
    S.traeStrong = { claude: cl(10, 120), codex: [main, trae] };
    const enabled = { PERSONAL_FALLBACK_FILE: path.join(path.dirname(ROUTE), '../references/personal-fallback.json') };
    const route = (...args) => parseRouteJSON(run('traeStrong', [...args, '--dry'], enabled));
    for (const category of ['implement', 'review']) {
      const r = route(category);
      assert.deepEqual([r.pick.account, r.pick.model, r.queuePatienceMin], ['trae', SOL, 20], category);
      assert.equal(r.eta.find(row => row.account === 'trae' && row.model === SOL).confidence, 'fallback');
      assert.match(r.why.join(' '), /TRAE gpt-6.2-sol first under user decision 2026-12-01 \(C-20261201-25\); if it has not started in 20 min, confirm no work, exclude this lane, and rerun the normal route order/);
      assert.equal(r.queueMode, 'automatic');
      assert.equal(r.pick.launcher, 'codex-worker');
      assert.equal(r.pick.workerArgs.includes('--queue-alt-start-min'), false);
      assert.deepEqual([r.queueAlternative.account, r.queueAlternative.model], ['trae', 'gpt-5.6-terra']);
    }
    fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify({
      [ASTRA]: { t: now, state: 'queued', position: 20, drainPerMin: 2 },
    }));
    const hard = route('implement-hard');
    assert.deepEqual([hard.pick.account, hard.pick.model, hard.queuePatienceMin], ['trae', ASTRA, 20]);
    assert.deepEqual([hard.queueAlternative.account, hard.queueAlternative.model], ['trae', FALLBACK_SOL]);
    assert.equal(route('implement', '--exclude-account', 'trae').pick.account, 'main');
    daily[SOL] = bucket(80, 80);
    const normalFallback = route('implement');
    assert.deepEqual([normalFallback.pick.account, normalFallback.pick.model, normalFallback.queuePatienceMin], ['trae', FALLBACK_SOL, 20]);
    // This forecast uses current eligibility; the live handoff reruns after excluding Sol.
    assert.deepEqual([normalFallback.queueAlternative.account, normalFallback.queueAlternative.model], ['trae', 'gpt-5.6-terra']);
    daily[FALLBACK_SOL] = bucket(80, 80);
    const normalPersonal = route('implement');
    assert.deepEqual([normalPersonal.pick.account, normalPersonal.pick.model], ['trae', ASTRA]);
    assert.equal(normalPersonal.queuePatienceMin, 20);
    daily[SOL] = bucket(17, 80);
    daily[FALLBACK_SOL] = bucket(1, 80);
    daily[ASTRA] = bucket(58, 58);
    fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify({
      [ASTRA]: { t: now, state: 'queued', position: 42, drainPerMin: 2 },
    }));
    const hardCurrentSol = route('implement-hard');
    assert.deepEqual([hardCurrentSol.pick.account, hardCurrentSol.pick.model, hardCurrentSol.queuePatienceMin], ['trae', SOL, 20]);
    daily[SOL] = bucket(80, 80);
    const hardFallbackSol = route('implement-hard');
    assert.deepEqual([hardFallbackSol.pick.account, hardFallbackSol.pick.model, hardFallbackSol.queuePatienceMin], ['trae', FALLBACK_SOL, 20]);
    assert.equal(hardFallbackSol.queueAlternative.decision, 'C-20261201-25');
    assert.notEqual(hardFallbackSol.queueAlternative.account, 'main', 'the company-only forecast is not the live re-route');
    daily[FALLBACK_SOL] = bucket(80, 80);
    const hardPersonal = route('implement-hard');
    assert.deepEqual([hardPersonal.pick.account, hardPersonal.pick.model], ['main', personalAstra]);
    daily[SOL] = bucket(17, 80);
    const escalation = route('debug', '--failures', '2', '--actual', `codex:${SOL}:xhigh@main`);
    assert.deepEqual([escalation.pick.account, escalation.pick.model], ['trae', SOL]);
    assert.equal(escalation.queuePatienceMin, null);
    trae.healthy = trae.live = false;
    const down = route('implement');
    assert.deepEqual([down.pick.account, down.pick.model], ['main', SOL]);
    assert.equal(down.queuePatienceMin, null);
    console.log('ok   TRAE strong first: normal and hard 6.2/6.1 ordering, baseline personal fallback, quality escalation, hub down and explicit exclusion');

    const ttHome = fs.mkdtempSync(path.join(tmp, 'ttadk-strong-first-'));
    const usage = (used) => ({ used, limit: 100, utilization: used, resetsAt: now + 6 * h });
    const ttadk = tt({ home: ttHome, models: [FALLBACK_SOL], usage: usage(80), usageSeenAt: now });
    S.traeStrong.codex.push(ttadk);
    trae.healthy = trae.live = true;
    daily[SOL] = bucket(80, 80);
    const setLane = (dir, state, position, drainPerMin) => fs.writeFileSync(path.join(dir, 'lane-state.json'),
      JSON.stringify({ [FALLBACK_SOL]: { t: now, state, position, drainPerMin } }));
    // Personal wins the ordinary queue comparison; the decision gives both company 6.1 lanes a chance.
    setLane(ttHome, 'queued', 6, 1);
    setLane(home, 'queued', 10, 1);
    const check = (category, pickAccount, baselineModel, ...args) => {
      const r = route(category, ...args);
      assert.deepEqual([r.pick.account, r.pick.model, r.queuePatienceMin],
        pickAccount === 'main' ? ['main', baselineModel, null] : [pickAccount, FALLBACK_SOL, 20], category);
      if (pickAccount !== 'main') {
        assert.equal(r.queueAlternative.decision, 'C-20261201-25', category);
        assert.notEqual(r.queueAlternative.account, 'main', `${category}: next admitted company lane precedes personal quota`);
        assert.match(r.why.join(' '), new RegExp(`${pickAccount.toUpperCase()} gpt-6.1-sol first`));
      }
    };
    for (const [category, baselineModel] of [['implement', SOL], ['implement-hard', personalAstra]]) {
      ttadk.usage = usage(80);
      daily[FALLBACK_SOL] = bucket(1, 80);
      check(category, 'trae', baselineModel);
      check(category, 'trae', baselineModel, '--exclude-account', 'ttadk');
      ttadk.healthy = false;
      check(category, 'trae', baselineModel);
      ttadk.healthy = true;
      ttadk.quotaOut = { kind: 'daily', resetsAt: now + 6 * h };
      check(category, 'trae', baselineModel);
      delete ttadk.quotaOut;
      ttadk.usage = usage(99.5);
      check(category, 'trae', baselineModel);
      daily[FALLBACK_SOL] = bucket(80, 80);
      if (category === 'implement-hard') {
        // Depleted priority quota still admits the ready Astra company lane.
        fs.writeFileSync(path.join(home, 'lane-state.json'), JSON.stringify({ [ASTRA]: { t: now, position: 0, state: 'ready' } }));
        const admitted = route(category);
        assert.deepEqual([admitted.pick.account, admitted.pick.model], ['trae', ASTRA]);
      } else check(category, 'main', baselineModel);
    }
    // On a ready hard-tier tie, free TRAE precedes TTADK.
    ttadk.usage = usage(80);
    daily[FALLBACK_SOL] = bucket(1, 80);
    trae.load[FALLBACK_SOL] = { percent: 30, t: now };
    setLane(ttHome, 'ready', 0, 1);
    setLane(home, 'ready', 0, 1);
    check('implement-hard', 'trae', personalAstra);
    console.log('ok   company 6.1 Sol before personal: TTADK, TRAE fallback, exhausted, excluded, unhealthy and provider denial; normal and hard');
  } catch (e) { fail++; console.log(`FAIL TRAE strong first: ${e.stack}`); }
}
finish(fail);
