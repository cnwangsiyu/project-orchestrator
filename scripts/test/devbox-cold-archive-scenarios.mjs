import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { archiveRun, coldArchiveConfig, companyOrigin, retireColdArchive } from '../lib/devbox-cold-archive.mjs';
import { remoteScripts } from '../devbox-run.mjs';
import { slotHygienePython } from '../lib/devbox-slot-hygiene.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-cold-archive-'));
const root = path.join(tmp, 'runner'), shared = path.join(tmp, 'shared');
const host = '10.0.0.10', run = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const control = path.join(root, 'runs', run), edits = path.join(control, 'slot-edits');
const stem = 'cdb4ee2aea69cc6a-11111111111111111111111111111111';
const sourceURL = 'git@code.byted.org:fixture/source.git';
const evidenceURL = 'git@code.byted.org:wangsiyu.chris/devbox-archive.git';
const sourceRemote = path.join(tmp, 'source-remote.git');
const evidenceRemote = path.join(tmp, 'evidence-remote.git');
const source = path.join(tmp, 'source');
const now = Date.now(), old = new Date(now - 72 * 3600 * 1000);
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0',
  GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
const files = new Map();
const dig = value => createHash('sha256').update(value).digest('hex');
const turn = (bin, args, { input, inputFile, outputFile, extraEnv } = {}) => {
  const res = spawnSync(bin, args, { env: { ...env, ...extraEnv }, input: inputFile ? fs.readFileSync(inputFile) : input, maxBuffer: 6 * 2 ** 20 });
  if (outputFile && !res.status) fs.writeFileSync(outputFile, res.stdout);
  return { code: res.status ?? 1, stdout: res.stdout?.toString(), stderr: res.stderr?.toString() };
};
const git = (...args) => {
  const result = turn('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args]);
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
};
const put = (name, contents) => {
  fs.writeFileSync(path.join(control, name), contents, { mode: 0o600 });
  fs.utimesSync(path.join(control, name), old, old);
};
const ssh = async (op, data, opts) => turn('python3', ['-c', remoteScripts[op], Buffer.from(JSON.stringify({ root, control, ...data })).toString('base64')], opts);

let corrupt = true, simulateLfs = true;
const runCommand = async (bin, args, opts = {}) => {
  if (bin === 'zstd') return turn('cp', [args.at(-1), args[2]]); // Compression is exercised by the live pilot, not required by the kit fixture.
  if (bin !== 'git') return turn(bin, args, opts);
  const scratch = args.find(arg => arg.startsWith('--git-dir=')) || '';
  const evidence = scratch.endsWith('/evidence-store');
  const url = evidence ? evidenceURL : sourceURL;
  if (args.includes('clean') && args.includes('lfs') && simulateLfs) {
    const payload = fs.readFileSync(opts.inputFile), digest = dig(payload);
    files.set(digest, payload);
    return { code: 0, stdout: `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${payload.length}\n` };
  }
  if (args.includes('lfs') && args.includes('env')) return { code: 0,
    stdout: `Endpoint=https://${url.replace('git@', '').replace(':', '/')}/info/lfs (auth=none)\n` };
  if (args.includes('lfs') && args.includes('push')) return { code: Number(!files.has(args.at(-1))) };
  if (args.includes('lfs') && args.includes('smudge')) {
    const payload = files.get(/oid sha256:([a-f0-9]{64})/.exec(opts.input)[1]);
    assert.ok(payload);
    fs.writeFileSync(opts.outputFile, corrupt ? 'bad-download' : payload);
    return { code: 0 };
  }
  if (args.includes('get-url')) return { code: 0, stdout: `${url}\n` };
  return turn(bin, args.map(arg => arg === url ? (evidence ? evidenceRemote : sourceRemote) : arg), opts);
};

try {
  fs.mkdirSync(edits, { recursive: true });
  fs.mkdirSync(shared);
  assert.equal(coldArchiveConfig(shared), null);
  fs.writeFileSync(path.join(shared, 'devbox-cold-archive.json'), '{"version":1,"projects":["fixture"],"git":true,"evidence":true}');
  const config = coldArchiveConfig(shared);
  assert.equal(companyOrigin(sourceURL), 'code.byted.org/fixture/source');
  assert.equal(companyOrigin('https://code.byted.org.evil/fixture/source'), null);
  assert.equal(companyOrigin('https://fixture@code.byted.org/fixture/source'), null);
  for (const name of ['owner.json', 'group.json']) put(name, JSON.stringify({ run, pid: 2147483647, start: '42' }));
  put('done.json', JSON.stringify({ run, gone: true }));
  put('output.log', 'fixture runner output\n');
  git('init', '-q', '--bare', sourceRemote);
  git('init', '-q', '--bare', evidenceRemote);
  git('init', '-q', source);
  const work = (...args) => git('-C', source, ...args);
  fs.writeFileSync(path.join(source, 'example.mjs'), 'export const count = 1;\n');
  fs.writeFileSync(path.join(source, '.gitattributes'), '*.tar.zst filter=lfs diff=lfs merge=lfs -text\n');
  work('add', '.'); work('commit', '-qm', 'base');
  const base = work('rev-parse', 'HEAD').trim();
  work('push', sourceRemote, 'HEAD:refs/heads/source');
  work('push', evidenceRemote, 'HEAD:refs/heads/runs');
  fs.writeFileSync(path.join(source, 'example.mjs'), 'export const count = 2;\n');
  work('add', 'example.mjs');
  fs.writeFileSync(path.join(source, 'example.mjs'), 'export const count = 3;\n');
  for (const [suffix, flags] of [['.patch', []], ['.index.patch', ['--cached']]])
    put(`slot-edits/${stem}${suffix}`, work('diff', ...flags, '--binary', '--no-renames', base, '--'));
  put(`slot-edits/${stem}.json`, JSON.stringify({ version: 1, origin: sourceURL, tree: '.', base }));
  const args = { host, shared, control, config, scratch: tmp, ssh, runCommand };
  const first = await archiveRun(args);
  assert.equal(first.indexed, 2, JSON.stringify(first));
  assert.ok(first.warnings.includes('LFS download size/SHA-256 mismatch'));
  const readIndex = () => fs.readFileSync(path.join(shared, 'archive/index.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  const [staged] = readIndex();
  assert.equal(staged.storage, 'git');
  assert.match(git('--git-dir', sourceRemote, 'show', `${staged.stagedCommit}:example.mjs`), /count = 2/);
  assert.match(git('--git-dir', sourceRemote, 'show', `${staged.commit}:example.mjs`), /count = 3/);
  assert.ok(fs.existsSync(path.join(control, 'output.log')));
  assert.ok(!readIndex().some(row => row.storage === 'git-lfs'));
  corrupt = false;
  const second = await archiveRun(args);
  assert.equal(second.remaining, 0, JSON.stringify(second));
  assert.ok(readIndex().some(row => row.name === 'output.log' && row.storage === 'git-lfs'));
  assert.equal((await retireColdArchive(args)).removedBytes, 0, 'newly verified rows still within hot window');
  put(`slot-edits/${stem}.patch`, 'changed after verification\n');
  const retired = await retireColdArchive({ ...args, justVerified: true });
  assert.ok(retired.removedBytes > 0);
  assert.ok(!fs.existsSync(path.join(control, 'output.log')));
  assert.ok(fs.existsSync(path.join(control, 'done.json')));
  assert.ok(fs.existsSync(path.join(edits, `${stem}.patch`)), 'a changed source must survive retirement');
  assert.ok(readIndex().some(row => row.event === 'retired' && row.path.endsWith('/output.log')));
  const link = path.join(control, 'output.log');
  fs.symlinkSync(path.join(control, 'done.json'), link);
  assert.notEqual((await ssh('cold-plan', { evidence: true })).code, 0);

  // The common git apply --index case must not spool two identical patches.
  const otherRun = 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff';
  const other = path.join(root, 'runs', otherRun);
  fs.mkdirSync(other);
  work('checkout', '--', 'example.mjs');
  const capture = `import json,os,pathlib,subprocess,sys,time\n${slotHygienePython}\n` +
    `root,control,workspace,origin=sys.argv[1:]; tree=pathlib.Path(workspace)\n` +
    `slot_archive(tree,tree,{'root':root,'control':control},[],[],origin)`;
  const saved = turn('python3', ['-c', capture, root, other, source, sourceURL]);
  assert.equal(saved.code, 0, saved.stderr);
  const captured = fs.readdirSync(path.join(other, 'slot-edits'));
  assert.equal(captured.filter(name => name.endsWith('.patch')).length, 1);
  const metadata = JSON.parse(fs.readFileSync(path.join(other, 'slot-edits', captured.find(name => name.endsWith('.json'))), 'utf8'));
  assert.equal(metadata.sameIndex, true);
  assert.equal(metadata.base, base);
  for (const name of ['done', 'owner', 'group']) fs.writeFileSync(path.join(other, `${name}.json`), JSON.stringify({ run: otherRun, gone: true, pid: 2147483647, start: '42' }));
  const archived = await archiveRun({ ...args, control: other, config: { ...config, evidence: false },
    ssh: (op, data, opts) => ssh(op, { control: other, ...data }, opts) });
  assert.equal(archived.indexed, 1, JSON.stringify(archived));
  const copied = readIndex().find(row => row.storage === 'git' && row.path.startsWith(`${other}/`));
  assert.equal(git('--git-dir', sourceRemote, 'rev-parse', `${copied.stagedCommit}^{tree}`), git('--git-dir', sourceRemote, 'rev-parse', `${copied.commit}^{tree}`));
  console.log('devbox cold archive scenarios passed');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
