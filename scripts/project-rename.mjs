#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { aliasFile, projectAliases, projectDataRoot, projectMutationGate, projectRenameMarker, readProjectAliases, validProjectSlug } from './lib/project-aliases.mjs';
import { atomicText, orchRoot, parseOptions, sharedDir } from './lib/task-storage.mjs';
import { acquireLock, readRegularFile } from './lib/shared-file.mjs';
import { followerAlive, readEvents, workerRunStates } from './lib/worker-events.mjs';
import { runningWorker, terminalWorker, trackedWorkers } from './lib/worker-running.mjs';
import { appProjectFields, appProjectView } from './res/device-app-state.mjs';
import { launchProject, readLaunches } from './lib/task-board.mjs';

const fail = message => { throw Error(message); };
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
const inode = st => st && `${st.dev}:${st.ino}`;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const json = value => JSON.stringify(value, null, 2) + '\n';
const regular = file => {
  const bytes = readRegularFile(file);
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail(`invalid UTF-8: ${file}`); }
};
const parse = (text, file) => {
  try { return JSON.parse(text); } catch { fail(`invalid JSON: ${file}`); }
};
const lockOptions = { ownerPid: true, timeoutMs: 0 };

function mapFields(value, fn) {
  if (Array.isArray(value)) return value.map(row => mapFields(row, fn));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    typeof child === 'string' ? fn(key, child) : mapFields(child, fn)]));
}

async function main() {
  const { opts, pos } = parseOptions(process.argv.slice(2), { values: ['from', 'to'], booleans: ['dry-run', 'apply', 'allow-running', 'rollback'] });
  const { from, to } = opts;
  if (pos.length || !validProjectSlug(from) || !validProjectSlug(to) || from === to
    || ['apply', 'dry-run', 'rollback'].filter(key => opts[key]).length !== 1
    || opts.rollback && opts['allow-running']) {
    fail('usage: project-rename.mjs --from OLD --to NEW (--dry-run|--apply|--rollback) [--allow-running]');
  }
  // --allow-running always means alias-only, including if the worker just ended.
  const aliasOnly = Boolean(opts['allow-running']);
  const shared = fs.realpathSync(sharedDir());
  const roots = [...new Set([orchRoot(), projectDataRoot()]
    .filter(root => fs.existsSync(root)).map(root => fs.realpathSync(root)))];
  const aliasesPath = aliasFile(shared), gate = projectMutationGate(shared), marker = projectRenameMarker(shared);
  const journalFile = path.join(shared, `.project-rename-${from}-to-${to}.json`);
  const pathPairs = roots.map(root => [path.join(root, from), path.join(root, to)]);
  const renamePath = value => {
    for (const [source, destination] of pathPairs) {
      if (value === source || value.startsWith(source + path.sep)) return destination + value.slice(source.length);
    }
    return value;
  };
  const slug = value => value === from ? to : value;
  const projectFields = (field, value) => field === 'project' ? slug(value) : value;
  const signPaths = new Set(['path', 'manifest_path', 'script', 'reference_script', 'reference_wrapper', 'reference_manifest', 'entitlements', 'method_receipt', 'ipa', 'input', 'output']);
  // Do not alter signer argv, request provenance, hashes, or any identity material.
  const signFields = (key, value) => key === 'project' ? slug(value) : signPaths.has(key) ? renamePath(value) : value;
  const files = [
    ['board/cards.ndjson', 'rows', row => ({ ...row, ...(row.project === from && { project: to }) })],
    ['user-queue.jsonl', 'rows', row => ({ ...row, ...(row.project === from && { project: to }) })],
    ['device-apps.json', 'json', data => ({ ...data, devices: Object.fromEntries(Object.entries(data.devices).map(([device, apps]) =>
      [device, Object.fromEntries(Object.entries(apps).map(([bundle, row]) => [bundle, appProjectView(row, slug)]))])) })],
    // routeFlags and scopes are immutable approval evidence. The reader checks
    // the original constraint hash even when the current request uses an alias.
    ['route-approvals.json', 'json', data => data.map(row => ({ ...row, ...(row.project === from && { project: to }) }))],
    ['rules-seen.json', 'json', data => mapFields(data, projectFields)],
    ['user-signing/registry.json', 'json', data => mapFields(data, signFields)],
    ['user-signing/identities.json', 'json', data => mapFields(data, projectFields)],
  ].map(([name, format, transform]) => ({ file: path.join(shared, name), format, transform }));

  const transformText = ({ file, format, transform }, before) => format === 'rows' ? before.replace(/[^\r\n]+/g, line => {
    if (!line.trim()) return line;
    const row = parse(line, file), updated = transform(row);
    return JSON.stringify(row) === JSON.stringify(updated) ? line : JSON.stringify(updated);
  }) : json(transform(parse(before, file)));
  const boardSpec = file => ({ file, format: 'json', transform: data => mapFields(data, projectFields) });
  function plan() {
    const filesForPlan = [...files];
    const { table, resolve } = readProjectAliases(shared, { strict: true });
    if (Object.hasOwn(table, from) && table[from] !== to || resolve(to) !== to) fail('conflicting existing project alias');
    if (!Object.hasOwn(table, from) && Object.values(table).includes(to)) fail('destination already has a project alias');
    const next = { ...table, [from]: to };
    const newAlias = !Object.hasOwn(table, from);
    const checkDestination = (row, file, fields = ['project']) => {
      if (newAlias) mapFields(row, (field, value) => {
        if (fields.includes(field) && value === to) fail(`destination project already appears in ${file}`);
        return value;
      });
      return row;
    };
    projectAliases(next);
    const prior = stat(journalFile) ? parse(regular(journalFile), journalFile) : null;
    if (prior && (prior.from !== from || prior.to !== to || typeof prior.stamp !== 'string' || !Array.isArray(prior.moves)
      || !Array.isArray(prior.rewrites))) fail('invalid rename journal');
    const stamp = prior?.stamp ?? `${new Date().toISOString().replace(/[^\dTZ]/g, '')}-${randomUUID()}`;
    if (!/^\d+T\d+Z-[a-f0-9-]{36}$/.test(stamp)) fail('invalid rename journal stamp');
    const moves = [], rewrites = [];
    const inspect = (source, destination, directory) => {
      const old = stat(source), fresh = stat(destination), recorded = prior?.moves.find(row => row.source === source && row.destination === destination);
      const valid = value => directory ? value?.isDirectory() : value?.isFile() && value.nlink === 1n;
      if (!old && !fresh) {
        if (recorded) fail(`both recorded move paths are missing: ${source}`);
        return null;
      }
      if (old?.isSymbolicLink() && fs.readlinkSync(source) === path.basename(destination) && valid(fresh)
        && recorded && (recorded.identity === inode(fresh) || !directory && prior.applied)) return { ...recorded, state: 'done' };
      if (!old && valid(fresh) && recorded?.identity === inode(fresh)) return { ...recorded, state: 'link' };
      if (!valid(old) || fresh || recorded && recorded.identity !== inode(old)) fail(`rename path conflict: ${source} -> ${destination}`);
      return { source, destination, identity: inode(old), state: 'move' };
    };
    for (const pair of pathPairs) {
      const entry = inspect(...pair, true);
      if (!entry) continue;
      moves.push(entry);
      const root = entry.state === 'move' ? entry.source : entry.destination;
      const file = path.join(root, 'board.json');
      if (stat(file)) filesForPlan.push(boardSpec(file));
    }
    const continuation = ['from', 'to'].map(key => path.join(shared, 'board', 'continuation', `${opts[key]}.json`));
    const continuationMove = inspect(...continuation, false);
    if (continuationMove) moves.push(continuationMove);
    if (prior && prior.moves.some(recorded => !moves.some(move => move.source === recorded.source))) fail('recorded rename roots differ from current roots');
    for (const { file, transform, format } of filesForPlan) {
      if (!stat(file)) continue;
      const before = regular(file);
      const fields = file.endsWith('/device-apps.json') ? appProjectFields : ['project'];
      const after = transformText({ file, format, transform: row => transform(checkDestination(row, file, fields)) }, before);
      if (format === 'rows' ? after !== before : JSON.stringify(parse(after, file)) !== JSON.stringify(parse(before, file))) {
        rewrites.push({ file, before, after, backup: `${file}.before-project-rename-${stamp}` });
      }
    }
    const aliasChange = table[from] !== to;
    if (aliasChange) {
      const before = stat(aliasesPath) ? regular(aliasesPath) : null;
      rewrites.unshift({ file: aliasesPath, before, after: json(next), backup: before === null ? null : `${aliasesPath}.before-project-rename-${stamp}` });
    }
    return { stamp, moves, rewrites, aliasChange, prior };
  }

  const releases = [];
  const lock = (file, options = lockOptions) => {
    const release = acquireLock(file, options);
    if (!release) fail(`lock busy: ${file}.lock`);
    releases.push(release);
  };
  const checkWorkers = async () => {
    const rows = readEvents(path.join(shared, 'worker-events.jsonl'));
    const { table } = readProjectAliases(shared, { strict: true });
    const names = projectAliases({ ...table, [from]: to });
    const launches = new Map(readLaunches().map(row => [`${row.account}:${row.thread}`, row]));
    const candidates = [...new Set([...trackedWorkers(rows), ...[...workerRunStates(rows).values()]
      .map(({ row }) => row).filter(row => ['ambiguous', 'unmatched'].includes(row.ownerResolution))])];
    return (await Promise.all(candidates.filter(row => !terminalWorker(row) && (row.event === 'running' || row.mayRun)
      && names.same(row.project ?? launchProject(launches.get(`${row.account}:${row.thread}`)), to)).map(async row => {
      if (aliasOnly && row.project !== to)
        return { account: row.account, thread: row.thread, task: row.task, running: 'not probed (alias-only)' };
      const status = followerAlive(row) ? { running: true } : await runningWorker(row);
      if (status.running !== false && row.project === to && !Object.hasOwn(table, from))
        fail('destination is already in use by a live or unresolved worker');
      return status.running === false ? null : { account: row.account, thread: row.thread, task: row.task, running: status.running ?? 'unknown' };
    }))).filter(Boolean);
  };
  function rollback() {
    if (!stat(journalFile)) fail('no phase B journal; alias-only rollback is an operator decision');
    const journal = parse(regular(journalFile), journalFile);
    if (journal.from !== from || journal.to !== to || !/^\d+T\d+Z-[a-f0-9-]{36}$/.test(journal.stamp)
      || !Array.isArray(journal.moves) || !Array.isArray(journal.rewrites)) fail('invalid rename journal');
    const paths = [...pathPairs, ...[['from', 'to'].map(key => path.join(shared, 'board', 'continuation', `${opts[key]}.json`))]];
    const bySource = new Map();
    for (const { source, destination, identity } of journal.moves) {
      const index = paths.findIndex(pair => pair[0] === source && pair[1] === destination);
      if (index < 0 || bySource.has(source)) fail('unexpected path in rollback journal');
      const directory = index < pathPairs.length;
      const old = stat(source), fresh = stat(destination);
      const link = old?.isSymbolicLink() && fs.readlinkSync(source) === path.basename(destination);
      if (fresh ? !(directory ? fresh.isDirectory() : fresh.isFile() && fresh.nlink === 1n)
        || (directory || !journal.applied && !link) && inode(fresh) !== identity || old && !link
        : inode(old) !== identity && (directory || !journal.applied || !old?.isFile() || old.nlink !== 1n)) {
        fail(`rollback path conflict: ${source}`);
      }
      const base = fresh ? destination : source;
      if ((directory ? [`${base}/board.json.lock`, `${base}/board.json.refresh.lock`] : [`${base}.lock`]).some(stat)) fail(`project state is busy: ${base}`);
      bySource.set(source, { fresh, destination, link, directory });
    }
    const boardPaths = [...bySource].filter(([, move]) => move.directory).map(([source, move]) =>
      [path.join(source, 'board.json'), boardSpec(path.join(move.fresh ? move.destination : source, 'board.json'))]);
    const specs = new Map([...files.map(spec => [spec.file, spec]), ...boardPaths]);
    const restore = [];
    for (const original of journal.rewrites) {
      const spec = specs.get(original);
      if (!spec) fail('unexpected rewrite in rollback journal');
      const backup = `${spec.file}.before-project-rename-${journal.stamp}`;
      if (!stat(backup)) continue; // Interrupted before the backup/write pair.
      const before = regular(backup), current = regular(spec.file);
      if (current === before) continue;
      if (current !== transformText(spec, before)) fail(`post-rename changes; refusing rollback: ${spec.file}`);
      restore.push({ file: spec.file, before });
    }
    for (const { file, before } of restore) {
      atomicText(file, before);
      if (regular(file) !== before) fail(`rollback readback failed: ${file}`);
    }
    for (const [source, { fresh, destination, link }] of [...bySource].reverse()) if (fresh) {
      if (link) fs.unlinkSync(source);
      fs.renameSync(destination, source);
      if (!stat(source) || stat(destination)) fail(`rollback readback failed: ${source}`);
    }
    const archived = `${journalFile}.rolled-back-${journal.stamp}`;
    if (stat(archived)) fail('rollback journal archive already exists');
    fs.renameSync(journalFile, archived);
    console.log(`Phase B rolled back; alias retained. Journal: ${archived}`);
  }
  let marked = false;
  try {
    // Writers of the user queue can update a task board while holding the queue lock.
    if (opts.apply || opts.rollback) {
      if (!aliasOnly) lock(path.join(shared, 'user-queue.jsonl'), { timeoutMs: 0 });
      lock(gate);
      atomicText(marker, json({ from, to, pid: process.pid }));
      marked = true;
      if (!aliasOnly) for (const { file } of files.filter(item => !item.file.endsWith('/user-queue.jsonl'))) {
        if (stat(file)) lock(file, { timeoutMs: 0 });
      }
    }
    const workers = await checkWorkers();
    if ((opts.apply || opts.rollback) && !aliasOnly) {
      // Writers take their own lock and check the marker again once holding it.
      const boards = pathPairs.flat().flatMap(dir => [`${dir}/board.json.lock`, `${dir}/board.json.refresh.lock`]);
      const nudges = [from, to].map(slug => path.join(shared, 'board', 'continuation', `${slug}.json.lock`));
      const busy = [...boards, ...nudges].find(stat);
      if (busy) fail(`project state is busy: ${busy}`);
    }
    if (opts.rollback) {
      if (workers.length) fail('workers are active or unresolved; stop dispatch and wait before rollback');
      return rollback();
    }
    const { stamp, moves, rewrites, aliasChange, prior } = plan();
    console.log(json({ from, to, phase: aliasOnly ? 'alias-only' : 'full', stamp, journal: aliasOnly ? null : journalFile,
      workers, aliasChange, moves: moves.map(({ identity, ...move }) => move),
      rewrites: rewrites.map(({ file, backup }) => ({ file, backup })),
      deferred: aliasOnly && (moves.some(move => move.state !== 'done') || rewrites.some(row => row.file !== aliasesPath)) }).trimEnd());
    if (!opts.apply) return;
    if (workers.length && !aliasOnly) fail('workers are active or unresolved; stop dispatch and wait, or use --allow-running for alias only');
    if (!aliasOnly) {
      const originalPath = file => moves.reduce((value, move) => value === path.join(move.destination, 'board.json')
        ? path.join(move.source, 'board.json') : value, file);
      const names = rewrites.filter(row => row.file !== aliasesPath).map(row => originalPath(row.file));
      if (prior && names.some(file => !prior.rewrites.includes(file))) fail('unexpected new rewrite; reconcile the existing rename journal');
      if (!prior) atomicText(journalFile, json({ from, to, stamp, rewrites: names,
        moves: moves.map(({ state, ...move }) => move) }));
    }
    for (const { file, before, after, backup } of rewrites) {
      if (aliasOnly && file !== aliasesPath) continue;
      if ((stat(file) ? regular(file) : null) !== before) fail(`file changed during rename: ${file}`);
      if (backup) {
        if (!stat(backup)) atomicText(backup, before);
        if (regular(backup) !== before) fail(`file no longer matches rename backup: ${file}`);
      }
      atomicText(file, after);
      if (regular(file) !== after) fail(`rewrite readback failed: ${file}`);
    }
    if (!aliasOnly) for (const { source, destination, state, identity } of moves) {
      if (state === 'move') {
        if (stat(destination) || inode(stat(source)) !== identity) fail(`path changed during rename: ${source}`);
        fs.renameSync(source, destination);
      }
      if (state !== 'done') fs.symlinkSync(path.basename(destination), source);
      if ((!prior?.applied || stat(destination)?.isDirectory()) && inode(stat(destination)) !== identity || fs.realpathSync(source) !== destination) fail(`move readback failed: ${source}`);
    }
    if (readProjectAliases(shared).resolve(from) !== to) fail('alias readback failed');
    if (!aliasOnly && !prior?.applied) {
      const journal = parse(regular(journalFile), journalFile);
      atomicText(journalFile, json({ ...journal, applied: true }));
    }
    console.log(aliasOnly ? 'Alias verified; project data and key rewrites were not changed.' : 'Alias, rewrites and compatibility links verified.');
  } finally {
    try { if (marked) fs.unlinkSync(marker); }
    finally { for (const release of releases.reverse()) release(); }
  }
}

main().catch(error => { console.error(`project rename: ${error.message}`); process.exitCode = 1; });
