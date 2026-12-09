import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { land } from '../land.mjs';
import { suiteInputSnapshots, findSuiteReceipts, saveSuiteReceipts } from '../lib/suite-receipts.mjs';
import { landingChainFile } from '../lib/landing-chain.mjs';
import { isolateLandingBatch } from '../lib/landing-batch.mjs';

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
  for (const name of ['alpha', 'beta']) {
    write(live, `scripts/${name}.mjs`, `export const value = '${name}';\n`);
    write(live, `scripts/test/${name}-scenarios.mjs`, `import '../${name}.mjs';\n`);
  }
  write(live, 'scripts/board.mjs', `import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(path.join(dir, 'board'))},JSON.stringify(process.argv.slice(2))+'\\n');`);
  write(live, 'scripts/test/run-all.mjs', `import fs from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
const args=process.argv.slice(2), names=args[args.indexOf('--files')+1].split(',');
const marker=${JSON.stringify(path.join(dir, 'gates'))};
fs.appendFileSync(marker,JSON.stringify({names,started:Date.now(),pid:process.pid})+'\\n');
const delayFile=${JSON.stringify(path.join(dir, 'delay'))};
if(fs.existsSync(delayFile)) await sleep(Number(fs.readFileSync(delayFile,'utf8')));
const results=names.map(file=>({file,place:'devbox',pass:!file.startsWith('alpha') || !fs.existsSync('bad-present.json'),exit:0,error:null,durationSec:0.01}));
for(const row of results) if(!row.pass) row.exit=1;
fs.writeFileSync(args[args.indexOf('--report')+1],JSON.stringify({results}));
if(results.some(row=>!row.pass))process.exitCode=1;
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

  const batch = fixture('batch');
  const a = batch.task('a', 'a.md', 'a', 'alpha-scenarios.mjs'), b = batch.task('b', 'b.md', 'b', 'beta-scenarios.mjs');
  const landed = await Promise.all([batch.invoke(a), batch.invoke(b)]);
  assert.equal(landed[0], landed[1]); assert.equal(batch.gates().length, 1, 'ready landings use one union gate');
  assert.deepEqual(new Set(batch.gates()[0].names), new Set(['alpha-scenarios.mjs','beta-scenarios.mjs']));
  assert.equal(rows(path.join(batch.dir, 'board')).length, 2);
  const c = batch.task('c', 'c.md', 'c', 'alpha-scenarios.mjs,beta-scenarios.mjs');
  await batch.invoke(c); assert.equal(batch.gates().length, 1, 'ancestor receipts avoid a second gate');
  const d = batch.task('d', 'scripts/alpha.mjs', 'export const value = 3;', 'alpha-scenarios.mjs,beta-scenarios.mjs');
  await batch.invoke(d); assert.deepEqual(batch.gates().at(-1).names, ['alpha-scenarios.mjs']);

  const overlap = fixture('overlap'); write(overlap.dir, 'delay', '800');
  const first = overlap.task('first', 'first.md', 'first', 'alpha-scenarios.mjs');
  const second = overlap.task('second', 'second.md', 'second', 'beta-scenarios.mjs');
  const firstRun = overlap.invoke(first);
  await wait(() => overlap.gates().length === 1);
  assert.equal(fs.existsSync(path.join(overlap.shared, 'kit-landings/queue.lock')), false, 'gate releases publication lock');
  const secondRun = overlap.invoke(second);
  await wait(() => overlap.gates().length === 2);
  assert.ok(overlap.gates()[1].started - overlap.gates()[0].started < 800, 'independent gates overlap');
  await Promise.all([firstRun, secondRun]);
  assert.equal(overlap.gates().length, 2, 'moving main reuses unchanged inputs');

  const failed = fixture('split');
  const bad = failed.task('bad', 'bad-present.json', '{}', 'alpha-scenarios.mjs');
  const good = failed.task('good', 'good.md', 'good', 'beta-scenarios.mjs');
  const dispositions = await Promise.allSettled([failed.invoke(bad), failed.invoke(good)]);
  assert.equal(dispositions[0].status, 'rejected'); assert.equal(dispositions[1].status, 'fulfilled');
  assert.equal(git(failed.remote, 'ls-tree', '--name-only', 'main', 'bad-present.json'), '');
  assert.equal(git(failed.remote, 'show', 'main:good.md'), 'good');
  assert.equal(rows(path.join(failed.dir, 'board')).length, 1);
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
await followLandingChain(${JSON.stringify(stateFile)},${JSON.stringify(request)},${JSON.stringify(new URL('../land.mjs', import.meta.url).pathname)});`;
  const launch = () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: ['ignore','pipe','pipe'] });
    const ended = new Promise(resolve => child.once('close', (status, signal) => resolve({status,signal})));
    let output = ''; child.stdout.on('data', b => {output += b;}); child.stderr.on('data', b => {output += b;});
    return { child, ended, output: () => output };
  };
  const follower = launch();
  await wait(() => durable.gates().length === 1); follower.child.kill('SIGKILL'); await follower.ended;
  const resumed = launch();
  assert.deepEqual(await resumed.ended, {status:0,signal:null}, resumed.output());
  assert.equal(durable.gates().length, 1); assert.equal(JSON.parse(fs.readFileSync(stateFile)).status, 'done');
  assert.match(resumed.output(), /CHAIN FOLLOW/);
  const duplicate = launch();
  assert.deepEqual(await duplicate.ended, {status:0,signal:null}, duplicate.output());
  assert.equal(durable.gates().length, 1, 'terminal chain reuse never dispatches another gate');
  assert.equal(fs.existsSync(path.join(durable.shared, 'kit-landings/queue.lock')), false);
  console.log('PASS landing concurrency: input receipts, union gates, overlap, bisection and detached reattachment');
} finally { fs.rmSync(root, {recursive:true,force:true}); }
