import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { foldCardLog } from '../board/card-log.mjs';
import { rulesShared } from './global-rules.mjs';
import { cursorTaskDirProblem } from './launch-contract.mjs';
import { sameProject } from './project-aliases.mjs';
import { readRegularFile, replaceRegularFile } from './shared-file.mjs';
import { exclusionMatches } from './pipeline/filters.mjs';
import { candidateParts, enumerateCandidates } from './pipeline/candidates.mjs';
import { familyOf, idOK, known, modelId } from './pipeline/common.mjs';
import { traeAdmissionForLane } from './pipeline/estimate.mjs';
import { browserCategories, supportsBrowserHostProof } from './browser-host.mjs';
import { QUEUE_NO_WORK_DEADLINE_MIN } from './pipeline/policy.mjs';
import { createTaskSpec } from './pipeline/taskspec.mjs';
import { exclusionFlags, exclusionSelectors, flagArgs, exclusionRefs, cursorTaskDirRepair } from './route-args.mjs';

const HOUR_MS = 60 * 60000;
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const receiptId = new RegExp(`^(?:stall|turn|capability):${uuid}$`, 'i');
const hostProofRef = 'capability:browser-host-proof';
const browserRuntimeRef = 'capability:browser-runtime';
const noticeId = new RegExp(`^(?:queue:)?${uuid}$`, 'i');
const read = file => { try { return JSON.parse(readRegularFile(file).toString('utf8')); } catch { return null; } };
const records = file => {
  try { return readRegularFile(file).toString('utf8').split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  }); } catch { return []; }
};
const fresh = (at, now) => Number.isFinite(at) && at <= now && now - at <= HOUR_MS;
const laneOf = row => row?.account && row?.model ? `exclude-lane:${row.account}:${row.model.toLowerCase()}` : null;
const scopeMatches = (row, task) => (!row.project || sameProject(row.project, task.project))
  && (!row.owner || row.owner === task.owner)
  && (!row.name || row.name === (task.flags.name ?? task.taskId));

// Only controllers that observed a stall or a failed/blocked turn issue receipts.
// Persist the opaque ID, wall-clock timestamp and exact selectors before use.
// The queue controller can evaluate a projected time; the router verifies
// receipt freshness against the real clock in its own process.
export function recordExclusionEvidence(kind, { selectors, project, owner, name, account, model, thread, turn, reason, category }, now = new Date().getTime()) {
  if (!['stall', 'turn', 'capability'].includes(kind) || !selectors?.length) throw Error('Exclusion receipt needs a kind and selectors.');
  const ref = `${kind}:${randomUUID()}`, dir = path.join(rulesShared(), 'route-exclusion-evidence');
  fs.mkdirSync(dir, { recursive: true });
  replaceRegularFile(path.join(fs.realpathSync.native(dir), `${ref}.json`), JSON.stringify({ ref, t: now, selectors, project, owner, name, account, model, thread, turn, reason, category }) + '\n', {exclusive:true});
  return ref;
}

const identified = value => typeof value === 'string' && value.length > 0 && value !== 'UNKNOWN';
const scopedBrowserBlock = row => browserCategories.includes(row.category)
  && [row.project, row.owner, row.name, row.thread, row.turn, row.account, row.model].every(identified)
  && idOK(row.account) && idOK(row.model) && row.model !== 'unknown' && row.reason === 'blocked-environment';

export function recordBrowserBlock(row) {
  if (!scopedBrowserBlock(row)) return null;
  const model = modelId(row.model);
  return recordExclusionEvidence('capability', { ...row, model, selectors: [laneOf({ ...row, model })] });
}

export function checkExclusionEvidence(task, { now, shared = rulesShared(), snapshot }) {
  const refs = exclusionRefs(task.flags['exclude-reason']);
  const selectors = exclusionSelectors(task.flags);
  if (!selectors.length) return [];
  const matches = new Map(selectors.map(selector => [selector, { selector, exclusion: task.exclusions.find(e => e.selector === selector), ref: null, suppliedRefs: refs }]));
  const accept = (ref, covered) => {
    for (const selector of covered ?? []) {
      const entry = matches.get(selector);
      if (entry && !entry.ref) entry.ref = ref;
    }
  };
  const notices = refs.filter(ref => noticeId.test(ref));
  if (notices.length) {
    const dir = path.join(shared, 'queue-decisions');
    let names = [];
    try { names = fs.readdirSync(dir).filter(name => name.endsWith('.json')); } catch {}
    for (const name of names) {
      const state = read(path.join(dir, name));
      const ref = notices.find(ref => ref.replace(/^queue:/, '') === state?.noticeId);
      if (ref && fresh(state.lastNoticeAt, now) && scopeMatches(state.row ?? {}, task)) accept(ref, [laneOf(state.row)]);
    }
    for (const row of records(path.join(shared, 'worker-events.jsonl'))) {
      if (!row || !fresh(row.t, now) || !scopeMatches(row, task)) continue;
      const ref = notices.find(ref => ref.replace(/^queue:/, '') === row.id || ref.replace(/^queue:/, '') === row.noticeId);
      if (ref && (['queue-stalled', 'queue-waiting'].includes(row.kind) || row.status === 'failed' || row.event === 'failed')) accept(ref, [laneOf(row)]);
    }
  }
  for (const ref of refs.filter(ref => receiptId.test(ref))) {
    const row = read(path.join(shared, 'route-exclusion-evidence', `${ref}.json`));
    if (row?.ref !== ref || !fresh(row.t, now) || !scopeMatches(row, task) || !Array.isArray(row.selectors)) continue;
    if (!ref.toLowerCase().startsWith('capability:')) accept(ref, row.selectors);
    else if (row.category === task.category && scopedBrowserBlock(row) && row.selectors.includes(laneOf(row))) accept(ref, [laneOf(row)]);
  }
  if (snapshot && browserCategories.includes(task.category) && refs.some(ref => [hostProofRef, browserRuntimeRef].includes(ref))) {
    const { candidates } = enumerateCandidates(task, snapshot);
    for (const { selector, exclusion } of matches.values()) {
      if (!exclusion || selector.startsWith('exclude-model:')) continue;
      const affected = candidates.map(candidate => ({ candidate, account: candidateParts(snapshot, candidate).account }))
        .filter(({ candidate, account }) => exclusionMatches(exclusion, account, candidate));
      if (!affected.length) continue;
      if (task.browserHost && refs.includes(hostProofRef) && affected.every(({ candidate, account }) => !supportsBrowserHostProof(task.browserHost, account, candidate))) accept(hostProofRef, [selector]);
      if (refs.includes(browserRuntimeRef) && affected.every(({ account }) => known(account.browserRuntime)?.ready === false)) accept(browserRuntimeRef, [selector]);
    }
  }
  if (refs.includes(cursorTaskDirRepair) && matches.has('exclude-account:cursor')) {
    const sandbox = task.sandbox === 'danger-full-access' ? (task.writes || task.runsTests ? 'workspace-write' : 'read-only') : task.sandbox;
    if (cursorTaskDirProblem(sandbox,task.flags.cwd,task.flags['task-dir'])) accept(cursorTaskDirRepair, ['exclude-account:cursor']);
  }
  const cardRefs = refs.filter(ref => /^C-[0-9]{8}-[a-z0-9-]+$/i.test(ref));
  if (cardRefs.length) {
    const cards = foldCardLog(records(path.join(shared, 'board', 'cards.ndjson')), now);
    for (const ref of cardRefs) {
      const card = cards.get(ref), answer = card?.latest, asked = card?.asked?.row;
      if (answer?.row.event !== 'answered' || answer.row.approved !== true || !fresh(Date.parse(answer.at), now)
          || !asked?.project || !scopeMatches(asked, task)) continue;
      if (Array.isArray(asked.routeExclusions)) accept(ref, asked.routeExclusions);
      // A card can also approve the exact selectors in the recorded user choice.
      for (const [, flag, values] of String(answer.row.answer ?? '').matchAll(/(?:^|\s)--(exclude-account|exclude-model|exclude-lane)\s+([\w.,:-]+)/g))
        accept(ref, exclusionSelectors({ [flag]: values }));
    }
  }
  return [...matches.values()];
}

// A slow observation explains this exact lane, not a blanket account/model
// exclusion. Keep running the counterfactuals so a different fast lane can veto.
export function describeExclusions(snapshot, evidence) {
  if (!evidence.length) return [];
  const slow = snapshot.lanes.flatMap(lane => {
    if (!lane.liveQueues) return [];
    const account = snapshot.accounts.find(a => a.id === lane.accountId);
    if (account?.kind !== 'trae') return [];
    const queue = traeAdmissionForLane(account,lane,snapshot.decisionAt)?.liveQueue;
    if (!queue || !(queue.stalled || queue.remainingMin > QUEUE_NO_WORK_DEADLINE_MIN)) return [];
    const { accountId, modelId } = lane;
    return [{ account, lane:{accountId,modelId,family:familyOf(modelId)}, queue }];
  });
  return evidence.map(({selector,exclusion,ref,suppliedRefs}) => {
    const liveQueues = slow.filter(row => exclusionMatches(exclusion,row.account,row.lane))
      .map(({lane,queue}) => ({ account:lane.accountId,model:lane.modelId,...queue }));
    return { selector,ref,suppliedRefs,status:ref ? 'verified' : liveQueues.length ? 'observed' : 'warned',
      ...(liveQueues.length ? {liveQueues} : {}) };
  });
}

function withoutUnverifiedExclusions(task, evidence) {
  const dropped = new Set(evidence.filter(entry => !entry.ref).map(entry => entry.selector));
  if (!dropped.size) return task;
  const flags = { ...task.flags };
  for (const flag of exclusionFlags) {
    const keep = exclusionSelectors({ [flag]: flags[flag] }).filter(selector => !dropped.has(selector));
    if (keep.length) flags[flag] = keep.map(selector => selector.slice(flag.length + 1)).join(',');
    else delete flags[flag];
  }
  if (!exclusionSelectors(flags).length) delete flags['exclude-reason'];
  return createTaskSpec({ ...task, flags, exclusions: task.exclusions.filter(exclusion => !dropped.has(exclusion.selector)) });
}

// Check the whole unverified set and each selector in isolation, retaining
// verified exclusions. An unrelated selector must not hide a counterfactual.
export function exclusionCounterfactuals(task, evidence) {
  const invalid = evidence.filter(entry => !entry.ref);
  if (!invalid.length) return [];
  return [withoutUnverifiedExclusions(task, invalid),
    ...(invalid.length > 1 ? invalid.map(entry => withoutUnverifiedExclusions(task, [entry])) : [])];
}

export function assertExclusionsJustified(plan, snapshot, evidence, command) {
  if (plan.kind !== 'launch') return;
  for (const seat of [plan.primary, ...plan.reviewers]) {
    if (!seat) continue;
    const { estimate, candidate } = seat;
    const { account } = candidateParts(snapshot, candidate);
    const invalid = evidence.filter(entry => !entry.ref && exclusionMatches(entry.exclusion, account, candidate));
    if (!invalid.length || estimate.stalled || estimate.capacityReset || !Number.isFinite(estimate.startDelayMin)
        || estimate.startDelayMin > QUEUE_NO_WORK_DEADLINE_MIN) continue;
    const argv = [plan.task.category, ...flagArgs(plan.task.flags)];
    throw Object.assign(Error(`${candidate.accountId}:${candidate.modelId} would be selected; fresh queue estimate ${Number(estimate.startDelayMin.toFixed(1))} min (threshold ${QUEUE_NO_WORK_DEADLINE_MIN} min). Missing, invalid or stale evidence for ${invalid.map(entry => entry.selector).join(', ')}.\nRetry without the unjustified exclusions: ${command(argv)}`),
    { code:'EXCLUSION_UNJUSTIFIED', exitCode:2 });
  }
}
