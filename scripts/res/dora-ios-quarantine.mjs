import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sameProject } from '../lib/project-aliases.mjs';
import { epoch, matchGeneration, need } from './dora-common.mjs';
import { writeNew } from './dora-lease-common.mjs';
import { snapshot, assertSame, clearJournalMarker, replaceJournal } from './dora-journal.mjs';
import { bundlePattern } from './dora-ios-app.mjs';
import { validEdgeTaskId } from './dora-official.mjs';

const markerPath = (root, generation) => path.join(root, 'locks', `.device-kit-dora-ios-${generation}-quarantine.json`);
export function iosQuarantines(root) {
  return fs.readdirSync(path.join(root, 'locks')).filter(name => /^\.device-kit-dora-ios(?:-[a-f0-9]{32})?-quarantine\.json$/.test(name))
    .map(name => path.join(root, 'locks', name));
}

export function requireNoIosQuarantine(root, serial, { skipLegacy = false } = {}) {
  for (const file of iosQuarantines(root)) {
    const row = JSON.parse(snapshot(file).text);
    if (row.journalVersion !== 1) {
      if (skipLegacy) continue;
      need(row.scope === 'serial' && row.serial && row.serial !== serial, 'Dora iOS has legacy cleanup evidence requiring reconciliation');
      continue;
    }
    const state = JSON.parse(snapshot(row.receipt + '.installs.json').text);
    need(state.generation === row.generation && state.project === row.project && state.task === row.task, 'Dora iOS journal does not match its marker');
    need(state.serial && state.serial !== serial, 'Dora iOS phone has pending cleanup; run dora-cleanup with its prior receipt');
  }
}

export function beginIosQuarantine(root, target, receipt, context) {
  const generation = randomUUID().replaceAll('-', ''), marker = markerPath(root, generation), journal = receipt + '.installs.json';
  const state = { kind: 'dora-ios', generation, ...context, ...target, receipt, installs: [] };
  writeNew(journal, JSON.stringify(state, null, 2) + '\n');
  writeNew(marker, JSON.stringify({ generation, ...context, receipt, journalVersion: 1 }) + '\n');
  const initial = snapshot(marker);
  let saved = snapshot(journal);
  const check = () => { assertSame(marker, initial); assertSame(journal, saved); };
  const save = () => { saved = replaceJournal(journal, state, check); };
  return {
    check, mark: check,
    recordLease(lease) { Object.assign(state, lease); save(); },
    recordInstall(app) { need(state.installs.length < 64, 'Dora iOS install inventory limit reached'); state.installs.push({ ...app }); save(); },
    recordEdgeTask(bundle, edge) {
      const app = state.installs.find(row => row.bundle === bundle);
      need(app?.edge && app.edge.providerGeneration === edge.providerGeneration && !app.edge.taskId,
        'Dora Edge task journal does not match the pending install');
      app.edge = { ...edge };
      save();
    },
    recordFallback(app, prior) {
      const index = state.installs.findIndex(row => row.bundle === app.bundle);
      const previous = state.installs[index];
      need(previous?.transport === 'dora-edge-resign' && validEdgeTaskId(previous.edge?.taskId)
        && previous.edge.taskId === prior.edge?.taskId && previous.edge.providerGeneration === state.providerGeneration
        && prior.edge.providerGeneration === state.providerGeneration && prior.bundle === app.bundle
        && previous.inputSha256 === prior.inputSha256 && prior.inputSha256 === app.inputSha256
        && app.transport === 'dora-url-resign' && app.baselineAbsent === true && app.edge === undefined
        && prior.edgeStatus === 'timeout' && ['absence verified', 'uninstalled; absence verified'].includes(prior.cleanup),
      'Dora fallback journal requires a settled Edge timeout and verified app absence');
      state.installs[index] = { ...app };
      save();
    },
    finish(uncertain) { check(); if (!uncertain) clearJournalMarker(marker, initial); },
    archiveReleased(archive) {
      check();
      need(state.installs.length === 0, 'Dora admission failover cannot archive an install journal');
      writeNew(archive + '.installs.json', JSON.stringify({ ...state, receipt: archive }, null, 2) + '\n');
      clearJournalMarker(marker, initial);
      assertSame(journal, saved);
      fs.unlinkSync(journal);
    },
  };
}

export function foreignIosOccupation(current, occupied, state, now = Date.now()) {
  const { usage, session_id: generation, occupier, serial, id, occupied_at, to_release_at } = current.session;
  if (usage !== 2 || typeof occupier !== 'string' || !occupier.trim()) return;
  const observedAt = new Date(now).toISOString();
  if (typeof generation === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(generation)
    && generation !== state.providerGeneration && (!occupied || matchGeneration(current, occupied, generation))) {
    return { id: generation, observedAt };
  }
  // Dora redacts a foreign session_id in public detail but still returns its
  // occupation record. Require this exact phone, no current-account row, and
  // a live occupation that started after the journaled generation expired.
  const started = epoch(occupied_at);
  if (generation === '' && !occupied && serial === state.serial && Number.isSafeInteger(id) && id > 0
    && started > Date.parse(state.expiresAt) && started <= now && now < epoch(to_release_at)) {
    return { id, idSource: 'provider-record-id', occupiedAt: new Date(started).toISOString(), observedAt };
  }
}

export function openIosQuarantine(root, context, prior) {
  const matches = iosQuarantines(root).map(file => ({ file, initial: snapshot(file) }))
    .filter(({ initial }) => JSON.parse(initial.text).receipt === prior);
  need(matches.length === 1, 'Dora iOS cleanup requires the exact pending receipt');
  const { file, initial } = matches[0], row = JSON.parse(initial.text);
  need(row.journalVersion === 1 && sameProject(row.project, context.project, root) && row.task === context.task,
    'Dora iOS cleanup requires the original task journal');
  const journal = prior + '.installs.json', saved = snapshot(journal), state = JSON.parse(saved.text);
  need(state.kind === 'dora-ios' && state.generation === row.generation && state.project === row.project && state.task === row.task
    && state.receipt === prior && Array.isArray(state.installs) && state.installs.length <= 64
    && new Set(state.installs.map(app => app.bundle)).size === state.installs.length
    && state.installs.every(app => bundlePattern.test(app.bundle ?? '') && app.baselineAbsent === true
      && /^[a-f0-9]{64}$/.test(app.inputSha256 ?? '') && ['name', 'version', 'build'].every(field => typeof app[field] === 'string' && app[field].length > 0)
      && (app.transport === 'dora-edge-resign' ? typeof state.providerGeneration === 'string' && state.providerGeneration
        && app.edge?.providerGeneration === state.providerGeneration
        && (app.edge.taskId === undefined || validEdgeTaskId(app.edge.taskId)) : app.edge === undefined)),
    'Dora iOS install inventory is unverified');
  const check = () => { assertSame(file, initial); assertSame(journal, saved); };
  return {
    state, check, mark: check,
    admissionReceipt() {
      const original = snapshot(prior), receipt = JSON.parse(original.text);
      if (receipt.leaseVerified !== false || state.installs.length !== 0) return;
      const { outcomes, timingsMs } = receipt;
      // Prior to the bdc outcome field, endpoint lookup followed verified
      // occupation and had its own timing entry. Accept only a failed legacy occupy.
      const legacy = outcomes && !Object.hasOwn(outcomes, 'bdc') && outcomes.occupy === 'UNVERIFIED'
        && receipt.status === 'UNVERIFIED' && receipt.cleanup?.release === 'UNVERIFIED' && !state.providerGeneration && Number.isFinite(timingsMs?.occupy)
        && ['leaseReadback', 'endpoint', 'connect', 'metadata', 'screenshot'].every(step => !Object.hasOwn(timingsMs, step))
        && outcomes.metadata === 'NOT_DISPATCHED' && outcomes.screenshot === 'NOT_DISPATCHED';
      need(receipt.kind === state.kind && receipt.serial === state.serial && receipt.model === state.model
        && receipt.os === state.osVersion && receipt.project === state.project && receipt.task === state.task
        && receipt.by === state.by && context.by === state.by && (outcomes?.bdc === 'NOT_DISPATCHED' || legacy)
        && outcomes?.connect === 'NOT_DISPATCHED' && !(receipt.installs?.length),
      'prior Dora iOS receipt does not verify an unused admission lease');
      check();
      return original;
    },
    reconcileAdmission(original, receiptFile, context, evidence) {
      check(); assertSame(prior, original);
      const result = { ...context, status: 'PASS', kind: state.kind, model: state.model, os: state.osVersion,
        idc: evidence.idc, installs: [], cleanup: { release: evidence.release },
        reconciliation: { prior, ...evidence } };
      writeNew(receiptFile, JSON.stringify(result, null, 2) + '\n');
      check(); assertSame(prior, original);
      clearJournalMarker(file, initial);
      return result;
    },
    reconcileReleased(occupation, receiptFile, context, idc) {
      const original = snapshot(prior), receipt = JSON.parse(original.text);
      need(receipt.kind === state.kind && receipt.serial === state.serial && receipt.model === state.model
        && receipt.os === state.osVersion && receipt.project === state.project && receipt.task === state.task
        && receipt.by === state.by && receipt.leaseVerified === true && receipt.status === 'UNVERIFIED'
        && receipt.cleanup?.release === 'UNVERIFIED' && receipt.cleanup.apps === 'verified'
        && Object.entries(receipt.cleanup).every(([field, value]) => field === 'release' || value !== 'UNVERIFIED')
        && Array.isArray(receipt.installs) && state.installs.length > 0 && receipt.installs.length === state.installs.length,
      'prior Dora iOS receipt does not verify app absence with only release pending');
      const installs = state.installs.map(app => {
        const matches = receipt.installs.filter(row => row?.bundle === app.bundle);
        const [observed] = matches;
        need(matches.length === 1 && ['inputSha256', 'name', 'version', 'build', 'transport'].every(field => observed[field] === app[field])
          && observed.edge?.taskId === app.edge?.taskId && ['absence verified', 'uninstalled; absence verified'].includes(observed.cleanup),
        'prior Dora iOS receipt does not verify absence of each journaled app');
        return { bundle: app.bundle, inputSha256: app.inputSha256, cleanup: observed.cleanup };
      });
      const result = { ...context, status: 'PASS', kind: state.kind, model: state.model, os: state.osVersion, idc,
        cleanup: { ...receipt.cleanup, release: 'generation absent' }, installs,
        reconciliation: { prior, priorGeneration: state.providerGeneration, foreignOccupation: occupation } };
      check(); assertSame(prior, original);
      writeNew(receiptFile, JSON.stringify(result, null, 2) + '\n');
      check(); assertSame(prior, original);
      clearJournalMarker(file, initial);
      return result;
    },
    finish(uncertain) { check(); if (!uncertain) clearJournalMarker(file, initial); },
  };
}
