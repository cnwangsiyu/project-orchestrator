import { sameProject } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bundlePattern, shaPattern } from './dora-project-actions.mjs';
import { need } from './dora-common.mjs';
import { writeNew } from './dora-lease-common.mjs';

const json = value => JSON.stringify(value, null, 2) + '\n';
const rulesOwner = '9850afbb-edd7-492b-b885-913ccbf40020';
const limit = 64;
export const androidQuarantine = root => path.join(root, 'locks', '.device-kit-dora-android-quarantine.json');

export function requireRecoveryOwner(env = process.env) {
  need(env.ORCHESTRATOR_OWNER === rulesOwner && !env.CODEX_WORKER_OWNER && !env.CODEX_WORKER_NAME,
    'Dora Android reconciliation must run in the rules owner session, not a worker');
}

export function requireNoQuarantine(root) {
  need(!fs.lstatSync(androidQuarantine(root), { throwIfNoEntry: false }),
    'Dora Android requires owner reconciliation of an earlier lease');
}

function snapshot(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    need(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077) && stat.size <= 64 * 1024,
      'Dora quarantine evidence is not a bounded private file');
    return { dev: stat.dev, ino: stat.ino, text: fs.readFileSync(fd, 'utf8') };
  } finally { fs.closeSync(fd); }
}

function assertSame(file, initial) {
  const current = snapshot(file);
  need(current.dev === initial.dev && current.ino === initial.ino && current.text === initial.text,
    'Dora quarantine evidence changed while the lock was held');
}

function clear(file, initial) {
  assertSame(file, initial);
  fs.unlinkSync(file);
  need(!fs.lstatSync(file, { throwIfNoEntry: false }), 'Dora quarantine marker removal could not be verified');
}

const journalFor = receipt => receipt.replace(/-receipt\.json$/, '-installs.json');

// The serial and install inventory belong in task-local evidence, not in res.
// An install is journaled before dispatch, including one whose reply is lost.
export function beginAndroidQuarantine(root, receipt, { generation, project, task }, target) {
  const marker = androidQuarantine(root), journal = journalFor(receipt);
  const state = { kind: 'dora-android', ...target, generation, project, task, packages: [] };
  writeNew(journal, json(state));
  writeNew(marker, json({ generation, project, task, receipt, journalVersion: 1 }));
  const initial = snapshot(marker);
  let currentJournal = snapshot(journal);
  return {
    record({ bundle, sha256 }) {
      need(state.packages.length < limit, 'Dora install inventory limit reached');
      state.packages.push({ bundle, sha256 });
      const pending = journal + '.' + randomUUID();
      try {
        writeNew(pending, json(state));
        assertSame(marker, initial);
        assertSame(journal, currentJournal);
        fs.renameSync(pending, journal);
        currentJournal = snapshot(journal);
      } finally { fs.rmSync(pending, { force: true }); }
    },
    clear: () => clear(marker, initial),
  };
}

export function openAndroidQuarantine(root, dir, context, prior) {
  const marker = androidQuarantine(root), initial = snapshot(marker);
  const row = JSON.parse(initial.text);
  need(/^[a-f0-9]{32}$/.test(row?.generation ?? '') && sameProject(row.project, context.project, root) && row.task === context.task
    && prior === path.join(dir, `dora-${row.generation}-receipt.json`) && row.receipt === prior,
  'Dora Android reconciliation requires the exact quarantined task and prior receipt path');
  need(row.journalVersion === undefined || row.journalVersion === 1, 'Dora Android quarantine version is not supported');
  const source = row.journalVersion === 1 ? journalFor(prior) : prior;
  const evidence = snapshot(source), record = JSON.parse(evidence.text);
  need(record?.kind === 'dora-android' && sameProject(record.project, row.project, root) && record.task === row.task
    && record.generation === row.generation && (row.journalVersion === 1 || record.leaseVerified === true)
    && Array.isArray(record.packages) && record.packages.length <= limit
    && record.packages.every(app => bundlePattern.test(app?.bundle ?? '') && app.bundle.length <= 255 && shaPattern.test(app.sha256 ?? ''))
    && new Set(record.packages.map(app => app.bundle)).size === record.packages.length,
  'Dora Android prior evidence does not prove the complete install inventory');
  const check = () => { assertSame(marker, initial); assertSame(source, evidence); };
  return { record, check, clear: () => { check(); clear(marker, initial); } };
}
