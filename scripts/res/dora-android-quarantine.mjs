import { sameProject } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { snapshot, assertSame, clearJournalMarker as clear, replaceJournal } from './dora-journal.mjs';
import { bundlePattern, shaPattern } from './dora-project-actions.mjs';
import { need } from './dora-common.mjs';
import { androidStagePattern } from './dora-android-transfer.mjs';
import { writeNew, taskDirectory } from './dora-lease-common.mjs';

const json = value => JSON.stringify(value, null, 2) + '\n';
const limit = 64;
export const androidQuarantine = (root, generation) => path.join(root, 'locks', `.device-kit-dora-android${generation ? '-' + generation : ''}-quarantine.json`);
export function androidQuarantines(root) {
  return fs.readdirSync(path.join(root, 'locks')).filter(name => /^\.device-kit-dora-android(?:-[a-f0-9]{32})?-quarantine\.json$/.test(name))
    .map(name => path.join(root, 'locks', name));
}

export function requireNoQuarantine(root, serial) {
  for (const file of androidQuarantines(root)) {
    const row = JSON.parse(snapshot(file).text);
    need(row.journalVersion === 1 && /^[a-f0-9]{32}$/.test(row.generation ?? ''), 'Dora Android has legacy cleanup evidence; run dora-cleanup with its prior receipt');
    const dir = taskDirectory(root, row, { supplied: path.dirname(row.receipt), shared: row.project === 'dora-android' });
    need(row.receipt === path.join(dir, `dora-${row.generation}-receipt.json`), 'invalid Dora quarantine receipt');
    const state = JSON.parse(snapshot(journalFor(row.receipt)).text);
    need(state.generation === row.generation && state.project === row.project && state.task === row.task, 'Dora install journal does not match its marker');
    need(serial && state.serial !== serial, 'Dora Android phone has pending cleanup; run dora-cleanup with its prior receipt');
  }
}

const journalFor = receipt => receipt.replace(/-receipt\.json$/, '-installs.json');

// The serial and install inventory belong in task-local evidence, not in res.
// An install is journaled before dispatch, including one whose reply is lost.
export function beginAndroidQuarantine(root, receipt, { generation, project, task }, target, { scoped = false } = {}) {
  const marker = androidQuarantine(root, scoped ? generation : undefined), journal = journalFor(receipt);
  const state = { kind: 'dora-android', ...target, generation, project, task, packages: [] };
  writeNew(journal, json(state));
  writeNew(marker, json({ generation, project, task, receipt, journalVersion: 1 }));
  const initial = snapshot(marker);
  let currentJournal = snapshot(journal);
  const save = () => { currentJournal = replaceJournal(journal, state, () => { assertSame(marker, initial); assertSame(journal, currentJournal); }); };
  return {
    recordLease(lease) { Object.assign(state, lease); save(); },
    recordStage(dir) {
      const stages = state.stages ??= [];
      need(stages.length < limit && androidStagePattern.test(dir) && !stages.includes(dir), 'invalid Dora staging inventory');
      stages.push(dir);
      save();
    },
    record({ bundle, sha256 }) {
      need(state.packages.length < limit, 'Dora install inventory limit reached');
      state.packages.push({ bundle, sha256 });
      save();
    },
    clear: () => clear(marker, initial),
  };
}

export function openAndroidQuarantine(root, dir, context, prior) {
  const generation = /^dora-([a-f0-9]{32})-receipt\.json$/.exec(path.basename(prior))?.[1];
  const scoped = generation && androidQuarantine(root, generation);
  const marker = scoped && fs.existsSync(scoped) ? scoped : androidQuarantine(root), initial = snapshot(marker);
  const row = JSON.parse(initial.text);
  need(/^[a-f0-9]{32}$/.test(row?.generation ?? '') && sameProject(row.project, context.project, root) && row.task === context.task
    && prior === path.join(dir, `dora-${row.generation}-receipt.json`) && row.receipt === prior,
  'Dora Android reconciliation requires the exact quarantined task and prior receipt path');
  need(row.journalVersion === undefined || row.journalVersion === 1, 'Dora Android quarantine version is not supported');
  const source = row.journalVersion === 1 ? journalFor(prior) : prior;
  const evidence = snapshot(source), record = JSON.parse(evidence.text);
  const stages = record?.stages === undefined ? [] : record.stages;
  need(Array.isArray(stages) && stages.length <= limit && stages.every(dir => typeof dir === 'string' && androidStagePattern.test(dir))
    && new Set(stages).size === stages.length, 'invalid Dora prior staging inventory');
  need(record?.kind === 'dora-android' && sameProject(record.project, row.project, root) && record.task === row.task
    && record.generation === row.generation && (row.journalVersion === 1 || record.leaseVerified === true)
    && Array.isArray(record.packages) && record.packages.length <= limit
    && record.packages.every(app => bundlePattern.test(app?.bundle ?? '') && app.bundle.length <= 255 && shaPattern.test(app.sha256 ?? ''))
    && new Set(record.packages.map(app => app.bundle)).size === record.packages.length,
  'Dora Android prior evidence does not prove the complete install inventory');
  const check = () => { assertSame(marker, initial); assertSame(source, evidence); };
  return { record, check, clear: () => { check(); clear(marker, initial); } };
}
