import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { land, preflight, resolveLandingTasks, parseLandingOptions } from '../land.mjs';
import { recordLandingPublication } from '../lib/landing-equivalence.mjs';
import { suiteInputSnapshots, findSuiteReceipts, saveSuiteReceipts, saveSuiteFailures, landingReceiptDirectory } from '../lib/suite-receipts.mjs';
import { candidateSuites } from '../lib/suite-candidate.mjs';
import { landingChainFile, followLandingChain } from '../lib/landing-chain.mjs';
import { processIdentityActive } from '../lib/process-identity.mjs';
import { isolateLandingBatch, registerLanding, landingBatchWarnings, claimLandingBatch, landingTurn, markLandingPublication } from '../lib/landing-batch.mjs';
import { recordWorkerItem, readWorkerItems } from '../lib/worker-disposition.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'landing-concurrency-')));
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (repo, file, value) => { fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), value); };
const commit = (repo, message) => {
  git(repo, 'config', 'user.name', 'fixture'); git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'add', '.'); git(repo, '-c', 'commit.gpgsign=false', 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
};
const wait = async predicate => {
  const until = Date.now() + 20_000;
  while (!predicate()) { assert.ok(Date.now() < until, 'fixture deadline exceeded'); await sleep(25); }
};
const rows = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

function fixture(name) {
  const dir = path.join(root, name); fs.mkdirSync(dir);
  const remote = path.join(dir, 'remote.git'), live = path.join(dir, 'live'), shared = path.join(dir, 'shared');
  git(dir, 'init', '--bare', '--initial-branch=main', remote); git(dir, 'clone', remote, live);
  write(live, 'scripts/lib/kit-releases.mjs', '// fixture\n');
  write(live, 'scripts/res/test/.keep', '');
  write(live, 'scripts/test/pipeline-invariants.mjs', '// invariant fixture\n');
  write(live, 'scripts/test/mini2-scenarios.mjs', "// references/devices.md is read by the simulated native suite\nconst guide = 'references/devices.md';\n");
  write(live, 'references/devices.md', Array.from({length: 20}, (_, i) => `line ${i}\n`).join(''));
  for (const name of ['alpha', 'beta']) {
    write(live, `scripts/${name}.mjs`, `${name === 'alpha' ? "import './alpha-dep.mjs';\n" : ''}export const value = '${name}';\n`);
    write(live, `scripts/test/${name}-scenarios.mjs`, `import '../${name}.mjs';\n`);
  }
  write(live, 'scripts/alpha-dep.mjs', 'export const dep = 1;\n');
  write(live, 'scripts/board.mjs', `import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(path.join(dir, 'board'))},JSON.stringify(process.argv.slice(2))+'\\n');`);
  write(live, 'scripts/test/run-all.mjs', `import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
const args=process.argv.slice(2), names=args[args.indexOf('--files')+1].split(',');
const marker=${JSON.stringify(path.join(dir, 'gates'))};
fs.appendFileSync(marker,JSON.stringify({names,priority:args.includes('--priority'),started:Date.now(),pid:process.pid})+'\\n');
const delayFile=${JSON.stringify(path.join(dir, 'delay'))};
if(fs.existsSync(delayFile)) await sleep(Number(fs.readFileSync(delayFile,'utf8')));
const holdFile=${JSON.stringify(path.join(dir, 'gate-hold'))};
while(fs.existsSync(holdFile)) await sleep(25);
fs.appendFileSync(${JSON.stringify(path.join(dir, 'gate-finishes'))},JSON.stringify({names,finished:Date.now()})+'\\n');
const results=names.map(file=>({file,place:file==='mini2-scenarios.mjs'?'mini2':'devbox',pass:!file.startsWith('alpha') || !fs.existsSync('bad-present.json'),exit:0,error:null,durationSec:0.01}));
for(const row of results) if(!row.pass) row.exit=1;
const infraFile=${JSON.stringify(path.join(dir, 'infra'))};
const infra=fs.existsSync(infraFile)?fs.readFileSync(infraFile,'utf8'):'';
for(const row of results) if(infra && row.place==='mini2') Object.assign(row,{pass:false,exit:null,status:'INFRA RETRYABLE',reason:'resource-busy',error:'REMOTE_UNAVAILABLE'});
fs.writeFileSync(args[args.indexOf('--report')+1],JSON.stringify({results}));
if(results.some(row=>!row.pass))process.exitCode=infra?Number(infra):1;
`);
  const previous = commit(live, 'baseline'); git(live, 'push', 'origin', 'HEAD:main'); git(live, 'checkout', '--detach', previous);
  const task = (id, file, value, suites) => {
    const tree = path.join(dir, id); git(dir, 'clone', remote, tree); write(tree, file, value);
    const sha = commit(tree, id);
    return { tree, sha, opts: { task: tree, commit: sha, suites, 'no-switch': true, 'no-explain-failures': true } };
  };
  const invoke = item => land(item.opts, { live, shared, refresh: () => {} });
  return { dir, remote, live, shared, previous, task, invoke, gates: () => rows(path.join(dir, 'gates')) };
}

try {
  assert.equal(parseLandingOptions(['--ready']).ready, true);
  assert.equal(parseLandingOptions(['--tasks', 'a,b', '--commit', 'a=abcd', '--commit', 'b=bcde']).commit, 'a=abcd,b=bcde');
  assert.throws(() => parseLandingOptions(['--task', 'a', '--ready']));
  assert.throws(() => parseLandingOptions(['--ready', '--commit', 'abcd']));
  assert.throws(() => parseLandingOptions(['--ready', '--retry', '--cancel']));

  const ready = fixture('all-ready');
  const readyTasks = ['a', 'b', 'c'].map(id => ready.task(id, `${id}.md`, id, 'alpha-scenarios.mjs,beta-scenarios.mjs'));
  const taskRoot = path.join(ready.shared, 'tasks'); fs.mkdirSync(taskRoot, { recursive: true });
  for (const item of readyTasks) {
    const directory = path.join(taskRoot, path.basename(item.tree)); fs.mkdirSync(directory);
    fs.renameSync(item.tree, path.join(directory, 'worktree'));
    item.tree = path.join(directory, 'worktree');
    fs.writeFileSync(path.join(directory, 'report.md'), 'DONE\n## Summary\nready\n');
  }
  const notDone = ready.task('blocked', 'blocked.md', 'blocked', 'alpha-scenarios.mjs');
  fs.renameSync(notDone.tree, path.join(taskRoot, 'blocked'));
  fs.writeFileSync(path.join(taskRoot, 'blocked/report.md'), 'BLOCKED\n');
  const already = path.join(taskRoot, 'already'); git(ready.dir, 'clone', ready.remote, already);
  fs.writeFileSync(path.join(already, 'report.md'), 'DONE\n');
  const foreign = fixture('foreign').task('foreign', 'foreign.md', 'foreign', 'alpha-scenarios.mjs');
  fs.renameSync(foreign.tree, path.join(taskRoot, 'foreign'));
  fs.writeFileSync(path.join(taskRoot, 'foreign/report.md'), 'DONE\n');
  const readyOpts = { ready: true, suites: 'alpha-scenarios.mjs,beta-scenarios.mjs', 'no-switch': true };
  assert.deepEqual(resolveLandingTasks(readyOpts, ready).map(item => item.taskId), ['a','b','c']);
  const explicit = resolveLandingTasks({ tasks: 'c,a', commit: `a=${readyTasks[0].sha},c=${readyTasks[2].sha}` }, ready);
  assert.deepEqual(explicit.map(item => item.sha), [readyTasks[0].sha, readyTasks[2].sha]);
  assert.throws(() => resolveLandingTasks({ tasks: 'a', commit: `missing=${readyTasks[0].sha}` }, ready), /unselected tasks/);
  const readyRevision = await land(readyOpts, ready);
  assert.equal(ready.gates().length, 1, 'three DONE tasks are registered before one union gate');
  assert.equal(rows(path.join(ready.dir, 'board')).length, 3);
  for (const item of readyTasks) assert.equal(git(ready.remote, 'merge-base', '--is-ancestor', item.sha, readyRevision), '');
  assert.equal(resolveLandingTasks(readyOpts, ready).length, 0, 'published tasks are excluded using fresh origin/main');

  const batchLedger = fs.readFileSync(path.join(ready.shared, 'rules-owner-ledger.md'), 'utf8');
  for (const item of readyTasks) assert.ok(batchLedger.includes(
    `published ${readyRevision} (orchestrator/${path.basename(path.dirname(item.tree))}) from ${item.sha}.`));

  const equivalents = fixture('equivalence');
  const done = (id, file = `${id}.md`, value = id) => {
    const item = equivalents.task(id, file, value, 'alpha-scenarios.mjs');
    const taskDir = path.join(equivalents.shared, 'tasks', id);
    write(taskDir, 'report.md', 'DONE\n');
    const tree = path.join(taskDir, 'worktree'); fs.renameSync(item.tree, tree);
    return { tree, sha: item.sha, project: 'orchestrator', taskId: id };
  };
  const ancestry = done('ancestry');
  const cherry = done('cherry'); write(cherry.tree, 'cherry2.md', 'cherry2'); commit(cherry.tree, 'second change');
  const squash = done('squash'); write(squash.tree, 'squash2.md', 'squash2'); commit(squash.tree, 'second change');
  const partial = done('partial'); write(partial.tree, 'partial2.md', 'not on main'); commit(partial.tree, 'second change');
  const missing = done('missing');
  const ledgerOnly = done('ledger-only'); const stale = done('stale-ledger');
  const otherProject = done('other-project');
  const revised = done('revised'); write(revised.tree, 'followup.md', 'new work'); commit(revised.tree, 'followup');
  done('conflict', 'conflict.md', 'task side');
  const merge = done('merge', 'merge-left.md', 'left');
  git(merge.tree, 'checkout', '--detach', equivalents.previous);
  write(merge.tree, 'merge-right.md', 'right'); const side = commit(merge.tree, 'right side');
  git(merge.tree, 'checkout', '--detach', merge.sha);
  git(merge.tree, 'merge', '--no-ff', '--no-commit', side);
  write(merge.tree, 'merge-only.md', 'new merge content'); commit(merge.tree, 'merge with new content');

  git(equivalents.live, 'fetch', ancestry.tree, ancestry.sha);
  git(equivalents.live, 'merge', '--ff-only', ancestry.sha);
  const treeEqual = done('tree-equal'); write(treeEqual.tree, 'ancestry.md', 'ancestry'); commit(treeEqual.tree, 'combine the same tree differently');
  write(equivalents.live, 'tree-equal.md', 'tree-equal'); commit(equivalents.live, 'matching historical tree');
  for (const name of ['cherry', 'cherry2', 'partial']) {
    write(equivalents.live, `${name}.md`, name); commit(equivalents.live, `different subject for ${name}`);
  }
  for (const [name, value] of [['merge-left', 'left'], ['merge-right', 'right']]) {
    write(equivalents.live, `${name}.md`, value); commit(equivalents.live, name);
  }
  for (const name of ['squash', 'squash2', 'main-only']) write(equivalents.live, `${name}.md`, name);
  write(equivalents.live, 'conflict.md', 'main side');
  const equivalentMain = commit(equivalents.live, 'aggregate publication');
  git(equivalents.live, 'push', 'origin', 'HEAD:main');
  git(equivalents.live, 'fetch', missing.tree, missing.sha);
  recordLandingPublication(equivalents.shared, [stale], missing.sha);
  recordLandingPublication(equivalents.shared, [ledgerOnly, revised, { ...otherProject, project: 'unrelated' }], equivalentMain);

  const dryOpts = { ...readyOpts, 'dry-run': true, commit: `cherry=${git(cherry.tree, 'rev-parse', 'HEAD')}` };
  const dryLines = [], dryLog = console.log;
  const dirtyPath = path.join(squash.tree, 'untracked'); fs.writeFileSync(dirtyPath, 'preserve me');
  const squashStatus = git(squash.tree, 'status', '--porcelain');
  console.log = line => dryLines.push(line);
  try { await land(dryOpts, equivalents); } finally { console.log = dryLog; }
  assert.deepEqual(dryLines.filter(line => line.startsWith('SKIP ')), [
    'SKIP ancestry: ancestry',
    'SKIP cherry: patch-equivalent',
    `SKIP ledger-only: ledger ${equivalentMain}`,
    'SKIP squash: no-op merge',
    'SKIP tree-equal: tree-equal',
  ]);
  assert.ok(dryLines.includes('BATCH MEMBERS conflict, merge, missing, other-project, partial, revised, stale-ledger'));
  assert.equal(git(squash.tree, 'status', '--porcelain'), squashStatus);
  assert.equal(fs.readFileSync(dirtyPath, 'utf8'), 'preserve me');
  assert.throws(() => git(squash.tree, 'cat-file', '-e', equivalentMain), 'dry-run does not fetch into a task clone');
  assert.equal(equivalents.gates().length, 0);

  const warningState = path.join(root, 'warning-state');
  const warningOptions = { live: ready.live, rulesMode: 'advisory', opts: { 'no-switch': true } };
  const warningA = registerLanding(warningState, { taskId: 'warning-a' }, warningOptions);
  const warningB = registerLanding(warningState, { taskId: 'warning-b' }, { ...warningOptions, opts: { 'no-switch': true, 'accept-not-run': 'mini2-scenarios.mjs' } });
  const warningMembers = claimLandingBatch(warningState, warningA);
  assert.equal(warningMembers.length, 1);
  assert.match(landingBatchWarnings(warningState, warningA, warningMembers).join('\n'), /only batch member while warning-b is ready.*--accept-not-run/);
  const failedChain = path.join(root, 'failed-chain.json'), failedRequest = { tree: ready.live };
  fs.writeFileSync(failedChain, JSON.stringify({ request: failedRequest, status: 'failed',
    error: 'recorded failure', exitCode: 7, finishedAt: Date.now() }));
  const replayLines = [], previousLog = console.log;
  console.log = (...args) => replayLines.push(args.join(' '));
  try {
    await assert.rejects(followLandingChain(failedChain, failedRequest, 'unused'), error => error.exitCode === 7);
  } finally { console.log = previousLog; }
  assert.match(replayLines.join('\n'), /CHAIN REPLAY failed from .*no new gate ran/);

  // The dependency and runner can change independently of the suite itself.
  const inputs = fixture('inputs'), tree = inputs.live;
  write(tree, 'scripts/test/run-all.mjs', '// stable input runner\n');
  inputs.previous = commit(tree, 'input runner');
  const specs = ['alpha','beta'].map(name => ({ name: `${name}-scenarios.mjs`, source: `scripts/test/${name}-scenarios.mjs`, args: [] }));
  const initial = suiteInputSnapshots(tree, inputs.previous, specs), cache = path.join(inputs.dir, 'receipts');
  saveSuiteReceipts(cache, inputs.previous, initial, specs.map(suite => ({ file: suite.name, place: 'devbox', pass: true, exit: 0, error: null, durationSec: 1 })));
  assert.equal(findSuiteReceipts(cache, tree, inputs.previous, initial).size, 2);
  write(tree, 'readme.md', 'unrelated\n'); const unrelated = commit(tree, 'docs');
  assert.equal(findSuiteReceipts(cache, tree, unrelated, suiteInputSnapshots(tree, unrelated, specs)).size, 2);
  write(tree, 'scripts/alpha.mjs', 'export const value = 2;\n'); const dependency = commit(tree, 'dependency');
  const changed = findSuiteReceipts(cache, tree, dependency, suiteInputSnapshots(tree, dependency, specs));
  assert.equal(changed.has('alpha-scenarios.mjs'), false); assert.equal(changed.has('beta-scenarios.mjs'), true);
  write(tree, 'scripts/test/run-all.mjs', '// changed runner\n'); const runner = commit(tree, 'runner');
  assert.equal(findSuiteReceipts(cache, tree, runner, suiteInputSnapshots(tree, runner, specs)).size, 0);
  const receipt = path.join(cache, fs.readdirSync(cache)[0]); fs.chmodSync(receipt, 0o600); fs.appendFileSync(receipt, 'tampered'); fs.chmodSync(receipt, 0o400);
  assert.equal(findSuiteReceipts(cache, tree, inputs.previous, initial).size, 1, 'tampering invalidates a receipt');
  const missingCache = path.join(inputs.dir, 'missing');
  saveSuiteReceipts(missingCache, inputs.previous, initial, [{ file: specs[0].name, place: 'mini2', pass: false, status: 'NOT RUN', exit: null }]);
  assert.equal(fs.readdirSync(missingCache).length, 0);
  git(tree, 'checkout', '--detach', inputs.previous); write(tree, 'branch.md', 'sibling'); const sibling = commit(tree, 'sibling');
  assert.equal(findSuiteReceipts(cache, tree, sibling, initial).size, 1);
  const siblingCache = path.join(inputs.dir, 'sibling-receipts');
  saveSuiteReceipts(siblingCache, dependency, initial, [{ file: specs[0].name, place: 'devbox', pass: true, exit: 0, error: null, durationSec: 1 }]);
  assert.equal(findSuiteReceipts(siblingCache, tree, sibling, initial).size, 0, 'a sibling commit is not reusable');

  const pass = (file, place = 'devbox') => ({ file, place, pass: true, exit: 0, error: null, durationSec: 1 });
  // Every suite depends on what its runner and transport load, also through
  // URLs, path helpers, Python and extensionless scripts.
  const loads = fixture('runtime-inputs'), loadsTree = loads.live;
  const runtimeFiles = {
    'scripts/test/run-all.mjs': "import '../transport.mjs';\n",
    'scripts/transport.mjs': `import fs from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname);
fs.readFileSync(new URL('./lib/wire.py', import.meta.url), 'utf8');
fs.readFileSync(path.join(here, 'lib/joined.py'), 'utf8');
fs.readFileSync(new URL('../references/policy.md', import.meta.url), 'utf8');
path.join(here, 'tool');
new URL('./shims/', import.meta.url);
`,
    'scripts/lib/wire.py': "from pathlib import Path\nimport wire_helper\nPath(__file__).with_name('costs.json').read_text()\n",
    'scripts/lib/wire_helper.py': "from runpy import run_path\nfrom pathlib import Path\nrun_path(str(Path(__file__).with_name('nested.py')))\n",
    'scripts/lib/nested.py': 'VALUE = 1\n', 'scripts/lib/costs.json': '{}\n', 'scripts/lib/joined.py': 'VALUE = 1\n',
    'scripts/tool': '#!/bin/sh\nexec python3 "$(dirname "$0")/lib/tool-helper.py"\n', 'scripts/lib/tool-helper.py': 'VALUE = 1\n',
    'scripts/shims/wrapped': '#!/bin/sh\n',
    'scripts/lib/unrelated.py': 'VALUE = 1\n', 'references/policy.md': 'policy\n', 'references/unrelated.md': 'prose\n',
  };
  for (const [file, content] of Object.entries(runtimeFiles)) write(loadsTree, file, content);
  fs.chmodSync(path.join(loadsTree, 'scripts/tool'), 0o755);
  let loadsRevision = commit(loadsTree, 'runtime inputs');
  const reusable = (file, content) => {
    const directory = fs.mkdtempSync(path.join(loads.dir, 'receipts-'));
    const before = suiteInputSnapshots(loadsTree, loadsRevision, specs);
    assert.deepEqual(before.unresolved, []);
    saveSuiteReceipts(directory, loadsRevision, before, specs.map(suite => pass(suite.name)));
    assert.equal(findSuiteReceipts(directory, loadsTree, loadsRevision, before).size, specs.length);
    write(loadsTree, file, content); loadsRevision = commit(loadsTree, `change ${file}`);
    return findSuiteReceipts(directory, loadsTree, loadsRevision, suiteInputSnapshots(loadsTree, loadsRevision, specs)).size;
  };
  for (const file of ['scripts/lib/wire.py', 'scripts/lib/wire_helper.py', 'scripts/lib/nested.py', 'scripts/lib/costs.json', 'scripts/lib/joined.py',
    'scripts/tool', 'scripts/lib/tool-helper.py', 'scripts/shims/wrapped', 'references/policy.md'])
    assert.equal(reusable(file, runtimeFiles[file] + '\n'), 0, `${file} is an input of every suite`);
  for (const file of ['scripts/lib/unrelated.py', 'references/unrelated.md'])
    assert.equal(reusable(file, runtimeFiles[file] + '\n'), specs.length, `${file} is not an input`);
  // A path that cannot be read from the source is reported, and until it is
  // resolved every production file is an input.
  for (const [file, line, reference] of [
    ['scripts/transport.mjs', "fs.readFileSync(new URL(process.argv[2], import.meta.url));", 'new URL(process.argv[2], import.meta.url)'],
    ['scripts/transport.mjs', 'fs.readFileSync(path.join(here, process.argv[2]));', 'path.join(here, process.argv[2])'],
    ['scripts/transport.mjs', 'await import(process.argv[2]);', 'import(process.argv[2])'],
    ['scripts/lib/wire.py', 'Path(__file__).with_name(NAME).read_text()', 'Path(__file__).with_name(NAME).read_text()'],
    ['scripts/lib/wire.py', 'HERE = Path(__file__).parent\n(HERE / NAME).read_text()', '(HERE / NAME).read_text()'],
    ['scripts/tool', '. "$(dirname "$0")/$1"', 'dirname "$0")/$1"'],
  ]) {
    write(loadsTree, file, runtimeFiles[file] + line + '\n'); const revision = commit(loadsTree, 'computed path');
    const snapshots = suiteInputSnapshots(loadsTree, revision, specs);
    assert.deepEqual(snapshots.unresolved, [`${file}: ${reference}`]);
    for (const snapshot of snapshots.values()) assert.ok(snapshot.inputs.some(([name]) => name === 'scripts/lib/unrelated.py'), reference);
    write(loadsTree, file, runtimeFiles[file]); loadsRevision = commit(loadsTree, 'remove the computed path');
  }
  // The kit itself must stay fully resolved, or no receipt survives a change.
  const kit = path.resolve(import.meta.dirname, '../..');
  const kitSnapshots = suiteInputSnapshots(kit, 'HEAD', candidateSuites(kit).registry);
  assert.deepEqual(kitSnapshots.unresolved, []);
  for (const [name, { inputs }] of kitSnapshots) assert.ok(inputs.some(([file]) => file === 'scripts/lib/devbox_nested_usage.py'), name);
  console.log('PASS files loaded by the runner and transport are inputs of every suite; computed paths fail closed');

  // Receipts a worker's plain run-all left for its commit replace the gate's
  // own run. Every other outcome, and every changed input, runs again.
  const snapshot = (tree, revision, names) => suiteInputSnapshots(tree, revision,
    candidateSuites(tree).registry.filter(suite => names.includes(suite.name)));
  const reuse = fixture('worker-run'), reuseStore = landingReceiptDirectory(reuse.shared);
  const both = ['alpha-scenarios.mjs', 'mini2-scenarios.mjs'];
  const reuseWork = reuse.task('worker', 'scripts/alpha.mjs', 'export const value = 7;');
  saveSuiteReceipts(reuseStore, reuseWork.sha, snapshot(reuseWork.tree, reuseWork.sha, both), [pass(both[0])]);
  const reuseProof = JSON.parse(fs.readFileSync(await preflight({ task: reuseWork.tree }, { shared: reuse.shared })));
  assert.equal(reuse.gates().length, 0, 'the preflight reuses the worker run of the same commit');
  assert.equal(reuseProof.receipts.length, 1);
  write(reuseWork.tree, 'scripts/test/alpha-scenarios.mjs', "import '../alpha.mjs';\n// changed suite\n");
  commit(reuseWork.tree, 'change the suite');
  await preflight({ task: reuseWork.tree }, { shared: reuse.shared });
  assert.deepEqual(reuse.gates().map(gate => gate.names), [['alpha-scenarios.mjs']], 'a changed suite runs again');

  const refused = fixture('refused-receipts'), refusedTree = refused.live, at = refused.previous;
  const refusedSnapshots = snapshot(refusedTree, at, both);
  const found = (directory, revision = at) => [...findSuiteReceipts(directory, refusedTree, revision,
    snapshot(refusedTree, revision, both)).keys()].sort();
  for (const [name, changes] of Object.entries({
    failed: { pass: false, exit: 1 }, 'timed-out': { pass: false, exit: null, error: 'ETIMEDOUT' },
    flake: { status: 'FLAKE' }, 'flaky-shard': { status: 'FLAKY-SHARD' }, local: { place: 'local' },
    skipped: { pass: false, exit: null, status: 'NOT RUN', reason: 'prior-failure' },
    unavailable: { pass: false, exit: null, status: 'INFRA RETRYABLE', reason: 'resource-busy' },
    'claimed-pass': { exit: null },
  })) {
    const directory = path.join(refused.dir, `refused-${name}`);
    assert.equal(saveSuiteReceipts(directory, at, refusedSnapshots, [{ ...pass(both[0]), ...changes }]).length, 0, name);
    assert.deepEqual(found(directory), [], name);
  }
  // A failure on the same inputs makes every pass unusable, in either order.
  for (const order of ['fail-first', 'pass-first']) {
    const directory = path.join(refused.dir, order);
    const steps = [() => saveSuiteFailures(directory, at, refusedSnapshots, [{ ...pass(both[0]), pass: false, exit: 1 }]),
      () => saveSuiteReceipts(directory, at, refusedSnapshots, [pass(both[0]), pass(both[1], 'mini2')])];
    for (const step of order === 'fail-first' ? steps : steps.toReversed()) step();
    assert.deepEqual(found(directory), ['mini2-scenarios.mjs'], order);
  }
  // Skips and lost transports are not failures.
  assert.equal(saveSuiteFailures(path.join(refused.dir, 'infra'), at, refusedSnapshots, [
    { ...pass(both[0]), pass: false, exit: null, status: 'NOT RUN' },
    { ...pass(both[0]), pass: false, exit: null, error: 'REMOTE_UNAVAILABLE' }]), 0);
  // Prose a suite reads is an input when another run's receipt is reused.
  const prose = path.join(refused.dir, 'prose');
  saveSuiteReceipts(prose, at, refusedSnapshots, [pass(both[0]), pass(both[1], 'mini2')]);
  assert.deepEqual(found(prose), both);
  write(refusedTree, 'references/devices.md', 'changed guide\n');
  assert.deepEqual(found(prose, commit(refusedTree, 'guide')), ['alpha-scenarios.mjs']);

  // A gate failure is remembered too, so a later green rerun cannot hide it.
  const failing = fixture('gate-failure'), failingStore = landingReceiptDirectory(failing.shared);
  const failingWork = failing.task('worker', 'scripts/alpha.mjs', 'export const value = 8;');
  write(failingWork.tree, 'bad-present.json', '{}'); const failingSha = commit(failingWork.tree, 'fail alpha');
  await assert.rejects(preflight({ task: failingWork.tree, 'no-explain-failures': true }, { shared: failing.shared }), /run-all failed/);
  const failingSnapshots = snapshot(failingWork.tree, failingSha, ['alpha-scenarios.mjs']);
  saveSuiteReceipts(failingStore, failingSha, failingSnapshots, [pass('alpha-scenarios.mjs')]);
  assert.equal(findSuiteReceipts(failingStore, failingWork.tree, failingSha, failingSnapshots).size, 0);
  console.log('PASS worker receipts are reused only for passing runs with identical inputs');

  const priorityState = path.join(root, 'priority-state');
  const normal = registerLanding(priorityState, { taskId: 'normal' }, warningOptions);
  const urgent = registerLanding(priorityState, { taskId: 'urgent' }, { ...warningOptions, opts: { ...warningOptions.opts, priority: true } });
  assert.equal(landingTurn(priorityState, normal), false);
  claimLandingBatch(priorityState, normal); markLandingPublication(normal, true);
  claimLandingBatch(priorityState, urgent); markLandingPublication(urgent, true);
  assert.equal(landingTurn(priorityState, normal, true), false);
  assert.equal(landingTurn(priorityState, urgent, true), true);

  // Worker preflight receipts cross private merge identities but not changes
  // to the suite inputs. A docs-only upstream edit is a different tree.
  const checked = fixture('preflight');
  const work = checked.task('worker', 'scripts/alpha.mjs', 'export const value = 42;');
  const changedMain = checked.task('upstream', 'references/devices.md', 'new unrelated documentation');
  const preflightReceipt = await preflight({ task: work.tree }, { shared: checked.shared });
  assert.equal(git(checked.remote, 'rev-parse', 'main'), checked.previous, 'preflight never publishes');
  const proof = JSON.parse(fs.readFileSync(preflightReceipt));
  assert.deepEqual(Object.keys(proof.fingerprints), ['alpha-scenarios.mjs']);
  assert.equal(proof.commit, work.sha);
  git(changedMain.tree, 'push', 'origin', 'HEAD:main');
  const board = spawnSync(process.execPath, [new URL('../board.mjs', import.meta.url).pathname, 'set', 'worker', '--project', 'orchestrator', '--landing-priority'],
    { env: { ...process.env, RULES_SHARED: checked.shared }, encoding: 'utf8' });
  assert.equal(board.status, 0, board.stderr);
  const published = await checked.invoke(work);
  assert.notEqual(published, proof.tip);
  assert.equal(checked.gates().length, 1, 'publication reuses worker suite receipts despite a different merge tree');

  // While a gate is running, an upstream edit to a different hunk of the same
  // reference document must not repeat either Linux or native checks.
  const docs = fixture('docs-recheck');
  const guide = fs.readFileSync(path.join(docs.live, 'references/devices.md'), 'utf8');
  const docsWork = docs.task('docs-worker', 'references/devices.md', guide.replace('line 0', 'task 0'), 'alpha-scenarios.mjs,mini2-scenarios.mjs');
  const docsUpstream = docs.task('docs-upstream', 'references/devices.md', guide.replace('line 19', 'upstream 19'));
  write(docs.dir, 'gate-hold', 'held');
  const pendingDocs = docs.invoke(docsWork);
  await wait(() => docs.gates().length === 1);
  git(docsUpstream.tree, 'push', 'origin', 'HEAD:main');
  const recheckStart = performance.now();
  fs.unlinkSync(path.join(docs.dir, 'gate-hold'));
  await pendingDocs;
  assert.equal(docs.gates().length, 1);
  console.log(`MEASURE doc-overlap gate completed to publication: ${((performance.now() - recheckStart) / 1000).toFixed(3)}s; additional suite dispatches: 0`);

  const dependencyMove = fixture('upstream-dependency');
  const depWork = dependencyMove.task('dep-worker', 'task.md', 'tracked edit', 'alpha-scenarios.mjs,mini2-scenarios.mjs');
  const depUpstream = dependencyMove.task('dep-upstream', 'scripts/alpha-dep.mjs', 'export const dep = 2;');
  write(dependencyMove.dir, 'gate-hold', 'held');
  const pendingDep = dependencyMove.invoke(depWork);
  await wait(() => dependencyMove.gates().length === 1);
  git(depUpstream.tree, 'push', 'origin', 'HEAD:main');
  fs.unlinkSync(path.join(dependencyMove.dir, 'gate-hold'));
  await pendingDep;
  assert.deepEqual(dependencyMove.gates().map(row => row.names), [
    ['alpha-scenarios.mjs', 'mini2-scenarios.mjs'], ['alpha-scenarios.mjs'],
  ], 'only the changed Linux suite input invalidates its receipt on moving main');

  const batch = fixture('batch');
  const a = batch.task('a', 'a.md', 'a', 'alpha-scenarios.mjs'), b = batch.task('b', 'b.md', 'b', 'beta-scenarios.mjs');
  const pendingItem = (fixture, task, runId, project = 'orchestrator') => recordWorkerItem({
    event: 'finished', owner: 'landing-fixture', account: 'fixture', project, task, runId, t: Date.now(),
  }, { shared: fixture.shared });
  const aItem = pendingItem(batch, 'a', 'a-result'), bItem = pendingItem(batch, 'b', 'b-result');
  const foreignItem = pendingItem(batch, 'a', 'foreign-result', 'other-project');
  write(batch.dir, 'delay', '150');
  const batchRun = Promise.all([batch.invoke(a), batch.invoke(b)]);
  await wait(() => batch.gates().length === 1);
  const laterItem = pendingItem(batch, 'a', 'later-result');
  const landed = await batchRun;
  assert.equal(landed[0], landed[1]); assert.equal(batch.gates().length, 1, 'ready landings use one union gate');
  assert.deepEqual(new Set(batch.gates()[0].names), new Set(['alpha-scenarios.mjs','beta-scenarios.mjs']));
  assert.equal(rows(path.join(batch.dir, 'board')).length, 2);
  const batchItems = await readWorkerItems({ shared: batch.shared, includeDisposed: true });
  for (const id of [aItem, bItem]) {
    const decision = batchItems.find(row => row.id === id).disposition;
    assert.equal(decision?.as, 'landed', 'every accepted task receives a landing disposition');
    assert.equal(decision.sha, landed[0], 'every accepted task receives the published batch SHA');
  }
  for (const id of [foreignItem, laterItem]) assert.equal(batchItems.find(row => row.id === id).disposition, undefined,
    'another project or a result created after submission stays pending');
  const c = batch.task('c', 'c.md', 'c', 'alpha-scenarios.mjs,beta-scenarios.mjs');
  await batch.invoke(c); assert.equal(batch.gates().length, 1, 'ancestor receipts avoid a second gate');
  const d = batch.task('d', 'scripts/alpha.mjs', 'export const value = 3;', 'alpha-scenarios.mjs,beta-scenarios.mjs');
  await batch.invoke(d); assert.deepEqual(batch.gates().at(-1).names, ['alpha-scenarios.mjs']);

  const overlap = fixture('overlap'); write(overlap.dir, 'gate-hold', 'hold both gates until they overlap');
  const first = overlap.task('first', 'first.md', 'first', 'alpha-scenarios.mjs');
  const second = overlap.task('second', 'second.md', 'second', 'beta-scenarios.mjs');
  second.opts['accept-not-run'] = 'mini2-scenarios.mjs';
  const overlapLines = [], originalLog = console.log;
  console.log = (...args) => { overlapLines.push(args.join(' ')); originalLog(...args); };
  try {
  const firstRun = overlap.invoke(first);
  await wait(() => overlap.gates().length === 1);
  assert.equal(fs.existsSync(path.join(overlap.shared, 'kit-landings/queue.lock')), false, 'gate releases publication lock');
  const secondRun = overlap.invoke(second);
  await wait(() => overlap.gates().length === 2);
  assert.equal(rows(path.join(overlap.dir, 'gate-finishes')).length, 0, 'both gates start before either can finish');
  fs.unlinkSync(path.join(overlap.dir, 'gate-hold'));
  await Promise.all([firstRun, secondRun]);
  assert.ok(overlap.gates()[1].started < rows(path.join(overlap.dir, 'gate-finishes'))[0].finished, 'independent gates overlap');
  assert.equal(overlap.gates().length, 2, 'moving main reuses unchanged inputs');
  assert.match(overlapLines.join('\n'), /BATCH WARN second: first is already gating.*--accept-not-run/);
  } finally { fs.rmSync(path.join(overlap.dir, 'gate-hold'), { force: true }); console.log = originalLog; }

  const failed = fixture('split');
  const bad = failed.task('bad', 'bad-present.json', '{}', 'alpha-scenarios.mjs');
  const good = failed.task('good', 'good.md', 'good', 'beta-scenarios.mjs');
  const badItem = pendingItem(failed, 'bad', 'bad-result'), goodItem = pendingItem(failed, 'good', 'good-result');
  const dispositions = await Promise.allSettled([failed.invoke(bad), failed.invoke(good)]);
  assert.equal(dispositions[0].status, 'rejected'); assert.equal(dispositions[1].status, 'fulfilled');
  assert.equal(git(failed.remote, 'ls-tree', '--name-only', 'main', 'bad-present.json'), '');
  assert.equal(git(failed.remote, 'show', 'main:good.md'), 'good');
  assert.equal(rows(path.join(failed.dir, 'board')).length, 1);
  const splitLedger = fs.readFileSync(path.join(failed.shared, 'rules-owner-ledger.md'), 'utf8');
  assert.ok(splitLedger.includes(`published ${dispositions[1].value} (orchestrator/good) from ${good.sha}.`));
  assert.doesNotMatch(splitLedger, /orchestrator\/bad/);
  const splitItems = await readWorkerItems({ shared: failed.shared, includeDisposed: true });
  assert.equal(splitItems.find(row => row.id === badItem).disposition, undefined, 'rejected task stays pending');
  assert.equal(splitItems.find(row => row.id === goodItem).disposition.sha, dispositions[1].value);
  let calls = 0;
  await assert.rejects(isolateLandingBatch([{file:'a'},{file:'b'}], async () => { calls++; throw Error('transport missing'); }), /transport missing/);
  assert.equal(calls, 1, 'environment failures do not trigger bisection');
  const interaction = await isolateLandingBatch([{file:'a'},{file:'b'}], async group => {
    if(group.length === 2) throw Object.assign(Error('interaction'), {code:'GATE_FAILED'});
  });
  assert.deepEqual(interaction.accepted.map(item => item.file), ['a']); assert.equal(interaction.rejected.has('b'), true);

  // Kill the following shell, keep the detached owner and its real gate alive,
  // then start another follower with exactly the same pinned request.
  const durable = fixture('durable'); write(durable.dir, 'delay', '2000');
  const item = durable.task('durable-task', 'durable.md', 'durable', 'alpha-scenarios.mjs');
  const request = { tree: item.tree, live: durable.live, shared: durable.shared, opts: item.opts };
  const stateFile = landingChainFile(durable.shared, request);
  const program = `import {followLandingChain} from ${JSON.stringify(new URL('../lib/landing-chain.mjs', import.meta.url).href)};
await followLandingChain(${JSON.stringify(stateFile)},${JSON.stringify(request)},${JSON.stringify(new URL('../land.mjs', import.meta.url).pathname)},{retry:process.argv.includes('--retry')});`;
  const launch = (retry = false) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program, ...(retry ? ['--', '--retry'] : [])], { stdio: ['ignore','pipe','pipe'] });
    const ended = new Promise(resolve => child.once('close', (status, signal) => resolve({status,signal})));
    let output = ''; child.stdout.on('data', b => {output += b;}); child.stderr.on('data', b => {output += b;});
    return { child, ended, output: () => output };
  };
  const follower = launch();
  await wait(() => durable.gates().length === 1); follower.child.kill('SIGKILL'); await follower.ended;
  const resumed = launch(true);
  assert.deepEqual(await resumed.ended, {status:0,signal:null}, resumed.output());
  assert.equal(durable.gates().length, 1); assert.equal(JSON.parse(fs.readFileSync(stateFile)).status, 'done');
  assert.match(resumed.output(), /CHAIN FOLLOW/);
  assert.doesNotMatch(resumed.output(), /CHAIN RETRY/, '--retry follows a still-running owner');
  const duplicate = launch();
  assert.deepEqual(await duplicate.ended, {status:0,signal:null}, duplicate.output());
  assert.match(duplicate.output(), /CHAIN REPLAY done from .*; no new gate ran; pass --retry to start a fresh gate/);
  assert.doesNotMatch(duplicate.output(), /SUITES RUN/);
  assert.equal(durable.gates().length, 1, 'terminal chain reuse never dispatches another gate');
  const retried = launch(true);
  assert.deepEqual(await retried.ended, {status:0,signal:null}, retried.output());
  assert.match(retried.output(), /CHAIN RETRY previous receipt/);
  assert.equal(durable.gates().length, 1, '--retry starts a new chain and reuses passing receipts');
  assert.equal(fs.readdirSync(path.dirname(stateFile)).filter(name => name.includes('.attempt-') && name.endsWith('.json')).length, 1);
  assert.equal(fs.existsSync(path.join(durable.shared, 'kit-landings/queue.lock')), false);
  // A complete infra-incomplete gate must retain every verified pass. Exercise
  // the actual detached --retry path, including a different private merge SHA
  // when unrelated main content advances and a dependency change on main.
  for (const [label, infraExit, upstreamFile, pending] of [
    ['same-inputs', 75, null, ['mini2-scenarios.mjs']],
    ['unrelated-main', 1, 'unrelated.md', ['mini2-scenarios.mjs']],
    ['changed-dependency', 75, 'scripts/alpha-dep.mjs', ['alpha-scenarios.mjs','mini2-scenarios.mjs']],
  ]) {
    const partial = fixture('retry-' + label);
    const work = partial.task('partial-task', 'task.md', 'task', 'alpha-scenarios.mjs,beta-scenarios.mjs,mini2-scenarios.mjs');
    const upstream = upstreamFile ? partial.task('upstream', upstreamFile, 'export const dep = 2;') : null;
    const partialRequest = { tree: work.tree, live: partial.live, shared: partial.shared, opts: work.opts };
    const partialChain = landingChainFile(partial.shared, partialRequest);
    const retryProgram = `import {followLandingChain} from ${JSON.stringify(new URL('../lib/landing-chain.mjs', import.meta.url).href)};
await followLandingChain(${JSON.stringify(partialChain)},${JSON.stringify(partialRequest)},${JSON.stringify(new URL('../land.mjs', import.meta.url).pathname)},{retry:process.argv.includes('--retry')});`;
    const run = retry => spawnSync(process.execPath, ['--input-type=module','-e',retryProgram,...(retry?['--','--retry']:[])], {encoding:'utf8',timeout:30_000});
    write(partial.dir, 'infra', String(infraExit));
    const failed = run(false);
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    const failedState = JSON.parse(fs.readFileSync(partialChain));
    assert.equal(failedState.status, 'failed');
    assert.equal(failedState.exitCode, 75);
    assert.equal(fs.readdirSync(path.join(partial.shared,'kit-landings/receipts')).length, 2, 'infra-only failure saves both passing Linux receipts');
    if (upstream) git(upstream.tree, 'push', 'origin', 'HEAD:main');
    fs.unlinkSync(path.join(partial.dir, 'infra'));
    const passed = run(true);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /CHAIN RETRY previous receipt/);
    assert.deepEqual(partial.gates().map(row=>row.names), [
      ['alpha-scenarios.mjs','beta-scenarios.mjs','mini2-scenarios.mjs'], pending,
    ], 'retry dispatches only incomplete or changed suite inputs');
  }
  // Publish the terminal receipt between a follower's running-state read and
  // its dead-owner probe. The owner must not be mistaken for an abandoned run.
  const terminal = JSON.parse(fs.readFileSync(stateFile));
  await wait(() => !processIdentityActive(terminal.owner));
  const racedFile = path.join(path.dirname(stateFile), 'terminal-read-race.json');
  fs.writeFileSync(racedFile, JSON.stringify({ ...terminal, status: 'running' }));
  const openFile = fs.openSync, readFile = fs.readFileSync;
  const descriptors = new Set();
  let chainReads = 0, publishedBetweenReadAndProbe = false;
  fs.openSync = (file, ...args) => {
    const fd = openFile(file, ...args);
    if (file === racedFile) descriptors.add(fd);
    else descriptors.delete(fd);
    return fd;
  };
  fs.readFileSync = (file, ...args) => {
    const content = readFile(file, ...args);
    if (descriptors.has(file) && ++chainReads === 3) {
      fs.writeFileSync(racedFile, JSON.stringify(terminal));
      publishedBetweenReadAndProbe = true;
    }
    return content;
  };
  try {
    assert.equal(await followLandingChain(racedFile, request, new URL('../land.mjs', import.meta.url).pathname), terminal.revision);
    assert.ok(publishedBetweenReadAndProbe, 'the terminal receipt was published after the stale running read');
  } finally { fs.openSync = openFile; fs.readFileSync = readFile; }
  const orphan = fixture('orphan'); write(orphan.dir, 'delay', '2000');
  const orphanTask = orphan.task('orphan-task', 'orphan.md', 'orphan', 'alpha-scenarios.mjs');
  const orphanRequest = { tree: orphanTask.tree, live: orphan.live, shared: orphan.shared, opts: orphanTask.opts };
  const orphanState = landingChainFile(orphan.shared, orphanRequest);
  const orphanProgram = `import {followLandingChain} from ${JSON.stringify(new URL('../lib/landing-chain.mjs', import.meta.url).href)};
    await followLandingChain(${JSON.stringify(orphanState)}, ${JSON.stringify(orphanRequest)},
      ${JSON.stringify(new URL('../land.mjs', import.meta.url).pathname)}, { notices: [{ taskId: 'orphan-task', project: 'orchestrator' }] });`;
  const orphanCaller = spawn(process.execPath, ['--input-type=module', '-e', orphanProgram], { stdio: 'ignore' });
  await wait(() => orphan.gates().length === 1);
  const owner = JSON.parse(fs.readFileSync(orphanState)).owner;
  assert.ok(processIdentityActive(owner));
  orphanCaller.kill('SIGKILL'); process.kill(owner.pid, 'SIGKILL');
  await wait(() => JSON.parse(fs.readFileSync(orphanState)).status === 'orphaned');
  const orphanBoard = JSON.parse(fs.readFileSync(path.join(orphan.shared, 'projects/orchestrator/board.json')));
  assert.ok(orphanBoard.tasks.some(row => row.id === 'orphan-task-landing-failed' && row.state === 'blocked'));
  assert.equal(git(orphan.remote, 'rev-parse', 'main'), orphan.previous);

  console.log('PASS landing concurrency: input receipts, union gates, overlap, bisection and detached reattachment');
} finally { fs.rmSync(root, {recursive:true,force:true}); }
