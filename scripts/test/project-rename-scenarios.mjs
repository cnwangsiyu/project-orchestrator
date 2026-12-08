import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readProjectAliases, projectAliases } from '../lib/project-aliases.mjs';
import { boardFile, projectForOwner, readBoard, setTask } from '../lib/task-board.mjs';
import { readCardApproval } from '../board/card-approval.mjs';
import { parseWorkers } from '../board/sources.mjs';
import { createTaskSpec } from '../lib/pipeline/taskspec.mjs';
import { approvalIdentityMatches } from '../lib/pipeline/filters.mjs';
import { findDecision } from '../lib/global-rules.mjs';
import { validateResTaskDir } from '../lib/worker-launch.mjs';
import { completionLeases } from '../lib/worker-completion.mjs';

const scripts = fileURLToPath(new URL('../', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-rename-')));
const root = path.join(tmp, 'state'), shared = path.join(root, '_shared'), dataRoot = path.join(tmp, 'data');
const from = 'web-old', to = 'web-new', owner = '33f6971e-3a77-4248-8c4e-ffc766f0a315';
const bundle = 'org.example.fixture', task = 'T1', cardId = 'C-FIXTURE', holder = 'fixture';
const source = path.join(dataRoot, from), destination = path.join(dataRoot, to);
const cards = path.join(shared, 'board/cards.ndjson'), apps = path.join(shared, 'device-apps.json');
const evidence = path.join(shared, 'worker-events.jsonl'), aliasesPath = path.join(shared, 'project-aliases.json');
const signing = path.join(shared, 'user-signing/registry.json'), scopeFile = path.join(shared, 'route-approvals.json');
const continuation = path.join(shared, `board/continuation/${from}.json`);
Object.assign(process.env, { ORCH_ROOT: root, RULES_SHARED: shared, ORCH_DATA_ROOT: dataRoot, RES_DIR: shared });
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
};
const read = file => fs.readFileSync(file, 'utf8');
const get = file => JSON.parse(read(file));
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
const node = (file, ...args) => run(process.execPath, [path.join(scripts, file), ...args]);
const rename = (...args) => node('project-rename.mjs', '--from', from, '--to', to, ...args);
const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
const res = (...args) => run('bash', [path.join(scripts, 'res/res'), ...args]);
try {
  const board = { schemaVersion: 1, project: from, tasks: [], note: `${from} free text` };
  write(path.join(root, from, 'board.json'), board);
  write(path.join(source, 'board.json'), board);
  write(path.join(source, 'tasks/T1/brief.md'), `# ${from} task`);
  write(continuation, { T1: { count: 2 } });
  const t = Date.now(), at = new Date(t - 1000).toISOString();
  write(cards, lines([{ id: cardId, event: 'asked', at, title: `${from} question`, project: from,
    devices: ['iphone11'], deviceTestPackage: bundle },
  { id: cardId, event: 'answered', at: new Date(t).toISOString(), project: from, approved: true }]));
  const artifact = path.join(source, 'tasks/T1/demo.ipa');
  write(signing, { entries: [{ id: 'pin', input: { path: artifact, sha256: 'synthetic-digest' },
    method: { argv: [artifact] }, requested_by: `${from} history` }] });
  write(apps, { schema: 1, devices: { 'iphone11': { [bundle]: { project: from, name: 'Fixture', version: '1', task, at: t,
    transferApprovedBy: from, transferReason: `loan from ${from}` },
  'org.example.other': { project: 'other', name: 'Other', version: '1', task, at: t,
    replacement: { owner: from, phase: 'active' }, reclaim: { project: from, borrower: 'other' } } } } });
  const attempt = { id: 'fixture-running', project: from, account: 'fixture', name: `old ${task}`, task, runId: 'fixture-live',
    owner, pid: process.pid, followerCommand: 'exec', event: 'running', t };
  write(evidence, lines([attempt]));
  const oldFlags = { name: `${from}-${task}`, project: from, 'task-dir': path.join(source, 'tasks', task), cwd: source };
  const make = flags => createTaskSpec({ category: 'lookup', flags, taskId: flags.name, requestId: 'fixture-request' });
  const original = make(oldFlags);
  const scope = { taskId: original.taskId, constraintHash: original.constraintHash };
  const record = { project: from, routeFlags: oldFlags, scopes: [scope], note: `Record for ${from}` };
  write(scopeFile, [record]);
  write(path.join(shared, 'resources.tsv'), 'iphone11\tdevice\topen\tfixture-udid\tfixture\n');
  write(path.join(shared, 'locks/iphone11.d/info'), `by\t${holder}\nproject\t${from}\ntask\t${task}\npid\t${process.pid}\nstart\t${Math.floor(Date.now() / 1000)}\nhost\t${os.hostname()}\n`);
  const before = [cards, apps, signing, scopeFile, evidence, continuation].map(read);

  const preview = JSON.parse(ok(rename('--dry-run', '--allow-running')));
  assert.equal(preview.deferred, true);
  assert.equal(preview.moves.length, 3);
  assert.equal(preview.workers.length, 1);
  const refused = rename('--apply');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /workers are active/);
  assert.equal(fs.existsSync(aliasesPath), false);
  const conflictApps = get(apps);
  conflictApps.devices.iphone11['org.example.other'].reclaim.borrower = to;
  write(apps, conflictApps);
  assert.match(rename('--apply', '--allow-running').stderr, /destination project already appears/);
  assert.equal(fs.existsSync(aliasesPath), false);
  write(apps, before[1]);
  ok(rename('--apply', '--allow-running'));
  assert.deepEqual([cards, apps, signing, scopeFile, evidence, continuation].map(read), before);
  assert.equal(fs.existsSync(destination), false);
  assert.equal(boardFile(to), path.join(root, from, 'board.json'));
  assert.equal(readBoard(to).project, to);
  setTask(to, task, { title: 'New ticket' });
  assert.equal(readBoard(from).tasks[0].id, task);
  assert.equal(get(boardFile(from)).project, from);
  assert.equal(projectForOwner(owner, [{ t, defaults: { owner, project: from } }]), to);
  assert.equal(findDecision([{ t, project: from, name: `${from}-${task}`, category: 'lookup' }], `${to}-${task}`, t, to).project, from);
  assert.equal(parseWorkers({ threads: [attempt] })[0].project, to);
  assert.ok((await readCardApproval(path.dirname(cards), { cardId, project: to, device: 'iphone11', bundle })).evaluate().scope);
  assert.match((await readCardApproval(path.dirname(cards), { cardId, project: 'other', device: 'iphone11', bundle })).error, /lease project/);
  assert.match(ok(res('device-app', 'check', '--device', 'iphone11', '--bundle', bundle, '--project', to)), /OWNED-BY-YOU/);
  assert.equal(res('device-app', 'check', '--device', 'iphone11', '--bundle', bundle, '--project', 'other').status, 4);
  assert.match(ok(res('device-app', 'claim', '--device', 'iphone11', '--bundle', bundle,
    '--project', to, '--name', 'Fixture', '--version', '1', '--task', task, '--by', holder,
    '--url-scheme', 'fixture-scheme')), /CLAIMED/);
  write(apps, before[1]);
  assert.equal(completionLeases({ project: to, task, shared }).held[0].id, 'iphone11');
  const listed = JSON.parse(ok(res('device-app', 'list', '--device', 'iphone11')));
  assert.equal(listed.find(row => row.bundle === 'org.example.other').replacement.owner, to);
  const newFlags = { ...oldFlags, project: to, name: `${to}-${task}`, 'task-dir': path.join(destination, 'tasks', task), cwd: destination };
  assert.equal(approvalIdentityMatches(make(newFlags), record, scope), true);
  assert.equal(approvalIdentityMatches(make({ ...newFlags, cwd: path.join(destination, 'different') }), record, scope), false);
  assert.equal(approvalIdentityMatches(make({ ...newFlags, project: 'other' }), record, scope), false);
  assert.equal(readProjectAliases().samePath(artifact, path.join(destination, 'tasks/T1/demo.ipa')), true);
  assert.equal(readProjectAliases().samePath(artifact, path.join(destination, 'tasks/T1/other.ipa')), false);
  assert.equal(readProjectAliases().samePath(artifact, path.join(tmp, to, 'tasks/T1/demo.ipa')), false);

  write(evidence, lines([attempt, { ...attempt, id: 'fixture-finished', event: 'finished', settled: true, t: t + 1 }]));
  const history = read(evidence);
  fs.mkdirSync(destination);
  assert.match(rename('--apply').stderr, /path conflict/);
  assert.equal(read(cards), before[0]);
  fs.rmdirSync(destination);
  fs.mkdirSync(`${apps}.lock`);
  assert.match(rename('--apply').stderr, /lock busy/);
  fs.rmdirSync(`${apps}.lock`);
  const result = ok(rename('--apply'));
  const journal = get(path.join(shared, `.project-rename-${from}-to-${to}.json`));
  assert.match(result, /compatibility links verified/);
  for (const move of journal.moves) assert.equal(fs.realpathSync(move.source), move.destination);
  assert.equal(fs.lstatSync(continuation).isSymbolicLink(), true);
  assert.equal(get(path.join(root, to, 'board.json')).project, to);
  assert.equal(get(path.join(destination, 'board.json')).project, to);
  assert.equal(validateResTaskDir(path.join(source, 'tasks/T1'), 'T1'), path.join(destination, 'tasks/T1'));
  assert.equal(read(path.join(destination, 'tasks/T1/brief.md')), `# ${from} task`);
  assert.equal(read(evidence), history);
  assert.equal(read(`${cards}.before-project-rename-${journal.stamp}`), before[0]);
  assert.equal(read(`${apps}.before-project-rename-${journal.stamp}`), before[1]);
  assert.equal(get(apps).devices['iphone11']['org.example.other'].replacement.owner, to);
  assert.equal(get(signing).entries[0].input.path, path.join(destination, 'tasks/T1/demo.ipa'));
  assert.equal(get(signing).entries[0].method.argv[0], artifact);
  assert.equal(get(signing).entries[0].input.sha256, 'synthetic-digest');
  assert.equal(get(scopeFile)[0].project, to);
  assert.deepEqual(get(scopeFile)[0].routeFlags, oldFlags);
  assert.equal(approvalIdentityMatches(make(newFlags), get(scopeFile)[0], scope), true);
  assert.equal(JSON.parse(read(cards).split('\n')[0]).title, `${from} question`);
  fs.unlinkSync(source); // Simulate interruption after a directory rename but before link creation.
  ok(rename('--apply'));
  assert.equal(fs.realpathSync(source), destination);
  assert.equal(JSON.parse(ok(rename('--dry-run'))).rewrites.length, 0);
  const phaseB = read(cards);
  write(cards, phaseB + lines([{ id: 'new-card', project: to }]));
  assert.match(rename('--rollback').stderr, /post-rename changes/);
  assert.equal(fs.realpathSync(source), destination);
  write(cards, phaseB);
  ok(rename('--rollback'));
  assert.equal(fs.lstatSync(source).isDirectory(), true);
  assert.equal(fs.existsSync(destination), false);
  assert.equal(read(signing), before[2]);
  assert.equal(read(cards), before[0]);
  assert.equal(readProjectAliases().resolve(from), to);
  assert.throws(() => projectAliases({ a: 'b', b: 'a' }), /cycle/);
  assert.throws(() => projectAliases({ a: '..' }), /slug/);
  console.log('PASS project alias phase A/B, worker and lease compatibility, exact scope, collision/lock refusal, backups and resume');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
