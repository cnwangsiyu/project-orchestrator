#!/usr/bin/env node
// outcome: record how a routed task ended, so the nightly review can compare vendors, models and categories on data.
//
//   outcome --project SLUG --name NAME --result pass|rework|fail|transport-failed [--rounds N] [--cause code|spec|process|infra|scope|transport]
//           [--retries N] [--scope-changes N] [--minutes M] [--reviewed] [--review-result blocking|none] [--note "..."]
//           [--correct] [--actual vendor:model:effort@account ...]
//
// Routed followers record provisional auto:true outcomes on completion. Use this CLI only for judgement/corrections:
// manual fields always override automatic records, even newer ones; --correct also overrides prior manual fields.
// Call it when acceptance/rework cause, scope changes or user cancellation differ from the automatic result:
//   pass   — accepted at its first check with no fix round (a review verdict of MERGE or MERGE-WITH-NOTES is a pass;
//            P2 notes are not rework)
//   rework — accepted after N fix rounds (--rounds N, counting every vendor's rounds)
//   fail   — abandoned, or the ladder was exhausted without an accepted result
// --reviewed marks that an independent review (not just your own look) judged it. --minutes is the wall-clock time from
// the first launch to acceptance. The record joins the task's routing decisions in route-log.jsonl by project + name,
// so it carries the vendor, model, effort and category of the first attempt and of the attempt that was accepted.
import { sameProject } from './lib/project-aliases.mjs';
import fs from 'node:fs';
import { readRecords } from './lib/route-log.mjs';
import { ROUTE_LOG, outcomeOwns, isReviewDecision, dedupeOutcomes, effectiveFirst, effectiveAccepted } from './lib/state.mjs';
import { environmentOutcome } from './lib/worker-result.mjs';

const argv = process.argv.slice(2), opts = {};
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('usage: outcome.mjs --project SLUG --name NAME --result pass|rework|fail|transport-failed [--rounds N] [--cause CAUSE] [--reviewed] [--note TEXT] (all options: see the header of this file)');
  process.exit(0);
}
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) {
  const k = argv[i].slice(2);
  const v = ['reviewed', 'correct'].includes(k) || argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
  if (k === 'actual') (opts.actual ??= []).push(v); else opts[k] = v;
}
const die = (m) => { console.error(`outcome: ${m}`); process.exit(2); };
if (typeof opts.project !== 'string' || typeof opts.name !== 'string') die('needs --project and --name (the same ones passed to route.mjs)');
let actual = opts.actual?.map((v) => {
  const match = typeof v === 'string' && v.match(/^([a-z][a-z0-9-]*):([a-zA-Z0-9._-]+):(low|medium|high|xhigh|max)@([a-zA-Z0-9._-]+)$/);
  if (!match) die('--actual takes vendor:model:effort@account (repeat in launch order)');
  const [, vendor, model, effort, account] = match;
  return { vendor, model, effort, account };
});
// Metadata-only appends/corrections keep the existing result and all omitted fields.
if(opts['review-result']!==undefined&&!['blocking','none'].includes(opts['review-result']))die('--review-result takes blocking or none');
if(opts['failure-kind']!==undefined&&!['tool','quality','infra','transport-failed'].includes(opts['failure-kind']))die('--failure-kind takes tool, quality, infra or transport-failed');
const metadataOnly = opts.result === undefined && (!!actual || !!opts.correct || opts['review-result']!==undefined || opts['failure-kind']!==undefined);
if (!metadataOnly && !['pass', 'rework', 'fail', 'transport-failed'].includes(opts.result)) die('--result takes pass, rework, fail or transport-failed');
if (opts.rounds === true) die('--rounds takes a whole number ≥ 0 or null');
const rounds = opts.rounds === undefined ? (opts.result === 'pass' ? 0 : null) : opts.rounds === 'null' ? null : Number(opts.rounds);
if (rounds !== null && (!Number.isInteger(rounds) || rounds < 0)) die('--rounds takes a whole number ≥ 0');
if (opts.result === 'rework' && !rounds) die('rework needs --rounds N (N ≥ 1)');
// A fix round means the first attempt was not accepted: `pass --rounds N` (N ≥ 1) is rework (nightly review 2026-11-06:
// 10 of 22 records said pass with 1–7 rounds, which showed a 100% first-pass rate).
// Silent conversion misrecorded first-attempt passes when callers counted turns as rounds (BC-82): refuse instead.
if (opts.result === 'pass' && rounds) die(`--rounds counts FIX rounds after a rejected first attempt, not turns. Accepted on the first attempt: --result pass with no --rounds (or --rounds 0). Needed ${rounds} fix round(s): --result rework --rounds ${rounds} --cause code|spec|process|infra|scope.`);
// Kinds of extra work, kept apart so the nightly review compares models on code rework only (rework retro 2026-11-10,
// user-approved): --retries N re-runs for infrastructure (quota, queue, device, signing, hub) — not rework; --cause is the
// main cause of the fix rounds: code (the worker's code), spec (brief/spec gap), process (review/acceptance/dispatch),
// infra (tools/devices/platform), scope (the requirement changed); --scope-changes N counts requirement changes.
const CAUSES = ['code', 'spec', 'process', 'infra', 'scope', 'transport'];
const cause = typeof opts.cause === 'string' ? opts.cause : opts.result === 'transport-failed' ? 'transport' : null;
if (opts.cause === true) die(`--cause takes ${CAUSES.join(', ')}`);
if (cause && !CAUSES.includes(cause)) die(`--cause takes ${CAUSES.join(', ')}`);
if (opts.result === 'rework' && !cause) console.error('outcome: say why it needed fix rounds with --cause code|spec|process|infra|scope (the nightly review compares models on code rework only)');
const count = (k) => { if (opts[k] === undefined) return 0; const n = Number(opts[k]); if (opts[k] === true || !Number.isInteger(n) || n < 0) die(`--${k} takes a whole number ≥ 0`); return n; };
const retries = count('retries'), scopeChanges = count('scope-changes');
const minutes = opts.minutes === undefined ? null : Number(opts.minutes);
if (opts.minutes === true || (minutes !== null && (!Number.isFinite(minutes) || minutes < 0))) die('--minutes takes a number ≥ 0');

const routes = readRecords(ROUTE_LOG);
// The task's own decisions: same project and name (with or without the "<project>-" prefix), or a name derived from it
// (NAME-fix1, NAME-r2). Reviews of the task are checks, not attempts, so they don't count as the pick.
const owned = routes.filter((r) => r.kind !== 'outcome' && r.pick && outcomeOwns(opts.project, opts.name, r));
const mine = owned.filter((r) => !isReviewDecision(r));
const hops = routes.filter((r) => r.kind === 'reroute' && r.automatic && r.from && r.to
  && outcomeOwns(opts.project, opts.name, r) && !isReviewDecision(r));
if (!actual && hops.length) {
  const pick = (p) => ({ vendor: p.vendor ?? 'codex', model: p.model, effort: p.effort, account: p.account });
  actual = [pick(hops[0].from), ...hops.map((r) => pick(r.to))];
}
if (!mine.length && owned.length) console.error(`outcome: ${opts.name} is a review run; record the outcome once, under the name of the task it reviewed`);
const first = mine[0]?.pick ?? null, last = mine.at(-1)?.pick ?? null;
let rec = {
  t: Date.now(), kind: 'outcome', project: opts.project, name: opts.name, result: opts.result, rounds, minutes, cause, retries, scopeChanges,
  reviewed: !!opts.reviewed,reviewResult:opts['review-result']??null, note: typeof opts.note === 'string' ? opts.note : null,
  failureKind:opts['failure-kind']??(opts.result === 'transport-failed' ? 'transport-failed' : mine.at(-1)?.failureKind??'quality'),
  category: mine[0]?.category ?? null, impact: mine[0]?.impact ?? null, first, accepted: ['fail','transport-failed'].includes(opts.result) ? null : last, decisions: mine.length,
  ...(actual ? { actual } : {}), automaticReroutes: hops.length,
};
// Record each task once, at close. A second record merges into the first in review-data (latest result, most rounds),
// so it only corrects; say so rather than let it pass as a new task (nightly review 2026-11-09).
const prior = routes.filter((r) => r.kind === 'outcome' && sameProject(r.project, opts.project) && (outcomeOwns(opts.project, opts.name, r) && outcomeOwns(opts.project, r.name, { project: opts.project, name: opts.name })));
if ((opts.correct || metadataOnly) && !prior.some((r) => !r.correction)) die(`${opts.correct ? '--correct' : '--actual without --result'} needs an existing outcome for this project/name`);
if (opts.correct || metadataOnly) {
  rec = { t: rec.t, kind: 'outcome', project: opts.project, name: opts.name,
    ...(opts.correct ? { correction: true } : {}), ...(!metadataOnly ? { result: opts.result, rounds } : {}) };
  const fields = { 'failure-kind':opts['failure-kind'], rounds, cause, retries, 'scope-changes': scopeChanges, minutes, reviewed: !!opts.reviewed,reviewResult:opts['review-result']??null, note: opts.note, actual, 'review-result':opts['review-result'] };
  for (const [flag, value] of Object.entries(fields)) if (opts[flag] !== undefined) rec[flag==='failure-kind'?'failureKind':flag==='review-result'?'reviewResult':flag === 'scope-changes' ? 'scopeChanges' : flag] = value;
  if (opts['failure-kind'] !== undefined && prior.some(environmentOutcome)) {
    const terminal = prior.findLast(r => r.thread && r.turn);
    if (terminal) Object.assign(rec,{thread:terminal.thread,turn:terminal.turn,category:terminal.category,role:terminal.role??'primary'});
  }
  if (opts.result === 'transport-failed' || opts['failure-kind'] === 'transport-failed') {
    const terminal = prior.findLast(r => r.thread && r.turn);
    Object.assign(rec,{ failureKind:'transport-failed',cause:'transport',
      ...(terminal ? {thread:terminal.thread,turn:terminal.turn,category:terminal.category,role:terminal.role??'primary'} : {}) });
  }
}
if (opts.correct) console.error(`outcome: appending correction for ${opts.name}; supplied fields override the aggregate, including lower or null rounds; existing lines stay intact`);
else if (metadataOnly) console.error(`outcome: appending metadata for ${opts.name}; existing result and omitted fields stay intact`);
else if (prior.length) console.error(`outcome: ${opts.name} already has ${prior.length} outcome record(s); manual fields override automatic records. Manual duplicates keep the most rounds and cannot override a correction. Use --correct to fix recorded fields.`);
fs.appendFileSync(ROUTE_LOG, JSON.stringify(rec) + '\n');
const effective = dedupeOutcomes([...prior, rec])[0], ranFirst = effectiveFirst(effective), ranLast = effectiveAccepted(effective);
console.log(`${opts.correct ? 'corrected' : 'recorded'} ${opts.project}/${opts.name}: ${effective.result}${effective.rounds ? ` after ${effective.rounds} round(s)` : ''}${effective.cause ? ` (${effective.cause})` : ''}${effective.retries ? `, ${effective.retries} infra re-run(s)` : ''}${effective.scopeChanges ? `, ${effective.scopeChanges} scope change(s)` : ''}`
  + (ranFirst ? ` — first ${ranFirst.vendor} ${ranFirst.model} ${ranFirst.effort}@${ranFirst.account ?? '?'}${!['fail','transport-failed'].includes(effective.result) && ranLast && ranLast !== ranFirst ? `, accepted on ${ranLast.vendor} ${ranLast.model} ${ranLast.effort}@${ranLast.account ?? '?'}` : ''}` : ' — no routing decision found for this name (pass the same --project/--name as route.mjs)'));
