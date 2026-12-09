import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TikTokPipeline, parseArgs, ttbuildCommand, parseReceipt, deviceCommands, execute, help } from '../tiktok-unattended.mjs';
import { unattendedBranch, unattendedDevice, fileDigest, readUnattendedProof } from '../lib/tiktok-unattended-proof.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiktok-unattended-'));
const git = (args, cwd) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
};
const repo = path.join(dir, 'source'), remote = path.join(dir, 'remote.git'), patches = path.join(dir, 'patches');
fs.mkdirSync(repo); fs.mkdirSync(patches);
git(['init', '-b', 'requirement'], repo);
git(['config', 'user.name', 'Fixture'], repo); git(['config', 'user.email', 'fixture@example.invalid'], repo);
fs.writeFileSync(path.join(repo, 'placeholder.txt'), 'baseline\n');
git(['add', 'placeholder.txt'], repo); git(['commit', '-m', 'fixture baseline'], repo);
const baseSha = git(['rev-parse', 'HEAD'], repo);
fs.writeFileSync(path.join(repo, 'placeholder.txt'), 'baseline\ncompiled placeholder flag\n');
git(['add', 'placeholder.txt'], repo); git(['commit', '-m', 'placeholder enable'], repo);
git(['format-patch', '-1', '-o', patches], repo);
git(['checkout', '-b', 'baseline', baseSha], repo);
git(['init', '--bare', remote], dir); git(['remote', 'add', 'origin', remote], repo);

const config = { platform: 'ios', repo, base: 'baseline', patches, task: 'fixture-prepare', out: path.join(dir, 'run'),
  group: 'fixture', 'project-id': '123', 'codebase-repo': 'fixture/host', target: 'm',
  'carrier-mr': '400', 'carrier-repo': 'fixture/supported-carrier', project: 'fixture', device: 'iphone11',
  bundle: 'org.example.fixture', name: 'Fixture' };
try {
  for (const task of ['../main', 'main/other', 'x..y', '-x', 'x.lock', 'x\n']) assert.throws(() => unattendedBranch(task));
  assert.equal(unattendedBranch('T123-test'), 'unattended/T123-test');
  for (const device of ['iphone15promax', 'iphone15-pro-max', 'ipad-air', 'dora-ios', 'another']) assert.throws(() => unattendedDevice('ios', device));
  assert.throws(() => unattendedDevice('android', 'iphone11'));
  assert.throws(() => parseArgs(['run', '--arg', 'anything']));
  assert.throws(() => ttbuildCommand({ ...config, dependency: ['effectsdk=main | ttbuild ios pack -t t'] }));
  assert.equal(ttbuildCommand(config), 'ttbuild ios pack -t m -tb unattended/fixture-prepare');
  assert.match(help, /pending live proof/);

  const commands = [], dry = new TikTokPipeline({ ...config, 'dry-run': true, out: path.join(dir, 'dry') },
    { exec: () => { throw Error('dry-run executed a command'); }, print: command => commands.push(command) });
  await dry.run('run');
  assert.equal(fs.existsSync(dry.root), false);
  for (const keyword of ['worktree', "'am'", "'push'", "'mr' 'create'", "'comment' 'create'", "'comment' 'list'", "'fetch'", "'install'", "'alert'", "'terminate'", "'screenshot'", "'hand-back'"])
    assert.ok(commands.some(command => command.includes(keyword)), `missing dry step ${keyword}`);
  assert.ok(!commands.some(command => /custom-fields|coverage|messages-send|uninstall|clear-data/.test(command)));

  const calls = [], fakeCLI = async (exe, args, opts) => {
    calls.push({ exe, args, opts });
    if (exe !== 'bytedcli') return execute(exe, args, opts);
    const shape = args.slice(2, 6).join(' ');
    if (shape.startsWith('bits mr search')) return JSON.stringify({ data: { total: 0, showing: 0, items: [] } });
    if (shape.startsWith('bits mr create')) return JSON.stringify({ data: { mr_id: 300 } });
    if (shape.startsWith('bits client workflow pipeline')) return JSON.stringify({ data: { iid: 42, source_branch: 'test/carrier' } });
    if (shape.startsWith('codebase mr get')) return JSON.stringify({ data: { wip: true, source_branch: 'test/carrier' } });
    if (shape.startsWith('codebase mr comment list')) return JSON.stringify({ data: { items: [] } });
    if (shape.startsWith('codebase mr comment create')) return JSON.stringify({ data: { id: 99 } });
    throw Error(`unexpected CLI fixture command ${shape}`);
  };
  const run = new TikTokPipeline(config, { exec: fakeCLI, print: () => {} });
  await run.run('prepare');
  assert.equal(git(['rev-parse', 'HEAD'], repo), baseSha, 'source checkout unchanged');
  assert.equal(git(['--git-dir', remote, 'rev-parse', 'refs/heads/unattended/fixture-prepare'], dir), run.state.steps.prepare.sha);
  assert.match(fs.readFileSync(path.join(run.state.steps.prepare.worktree, 'placeholder.txt'), 'utf8'), /compiled placeholder flag/);
  await run.run('mr'); await run.run('build');
  const creates = calls.filter(c => c.exe === 'bytedcli' && c.args.includes('create'));
  assert.equal(creates.length, 2);
  assert.ok(!creates[0].args.includes('--custom-fields')); assert.ok(creates[0].args.includes('--wip'));
  assert.deepEqual(creates[1].args.slice(-2), ['--body', ttbuildCommand(config)]);
  assert.equal(creates[1].args[creates[1].args.indexOf('-R') + 1], 'fixture/supported-carrier', 'carrier kind is configurable');
  const resumed = new TikTokPipeline(config, { exec: fakeCLI, print: () => {} });
  await resumed.run('build'); assert.equal(calls.filter(c => c.exe === 'bytedcli' && c.args.includes('create')).length, 2);
  assert.throws(() => new TikTokPipeline({ ...config, device: 'iphone8' }), /bound/);
  assert.throws(() => new TikTokPipeline({ ...config, task: 'main/escape' }), /bound/);

  const b = run.state.steps.build, p = run.state.steps.prepare;
  const expected = { ...b, platform: 'ios', branch: p.branch };
  const completion = (job = 700, url = 'https://voffline.example.bytedance.net/TikTok.ipa') => ({ id: 100, create_time: b.notBefore + 1000,
    content: JSON.stringify({ text: `Task Completion Notification\nTrigger Command: ${b.command}\n【Binding MR】: 400\n【Depending commit】: ${p.sha}\nJob ID: ${job}\nTikTok_iOS version: 48.1.0\n${url}` }) });
  const receipt = parseReceipt({ data: { items: [completion()] } }, expected);
  assert.equal(receipt.jobId, '700'); assert.equal(receipt.version, '48.1.0'); assert.equal(receipt.hostSha, p.sha);
  assert.equal(parseReceipt({ data: { items: [{ ...completion(), create_time: b.notBefore - 1 }] } }, expected), null);
  assert.equal(parseReceipt({ data: { items: [completion()] } }, { ...expected, bitsMr: '401', iid: '43' }), null);
  assert.equal(parseReceipt({ data: { items: [completion()] } }, { ...expected, hostSha: 'a'.repeat(40) }), null);
  assert.equal(parseReceipt({ data: { items: [completion(700, 'https://voffline.example.bytedance.net/TikTok.apk')] } }, expected), null);
  assert.throws(() => parseReceipt({ data: { items: [completion(), completion(701)] } }, expected), /ambiguous/);
  // Fields split across independent notifications never become a synthetic receipt.
  assert.equal(parseReceipt({ items: [{ create_time: b.notBefore + 1000, text: `Task Completion Notification\n${b.command}\nBinding MR:400\n${p.sha}\nJob ID:700` },
    { create_time: b.notBefore + 1000, text: 'TikTok_iOS version: 48.1.0\nhttps://voffline.example.bytedance.net/TikTok.ipa' }] }, expected), null);

  const apk = path.join(run.root, 'fixture.apk'); fs.writeFileSync(apk, 'fixture package bytes');
  const android = { ...config, platform: 'android', target: 'tiktok', device: 's21', by: 'fixture' };
  const androidCommands = deviceCommands(android, apk, fileDigest(apk), run.file, path.join(run.root, 'evidence.png'));
  assert.ok(androidCommands.install[0].includes('--no-auto-alerts'));
  assert.ok(androidCommands.install[0].includes('--unattended-proof'));
  assert.ok(!Object.values(androidCommands).flat().some(row => row.includes('uninstall') || row.includes('--fresh-container') || row.includes('--arg') || row.includes('--env')));

  const proofState = { schema: 1, config: android, steps: { prepare: p,
    build: { ...b, command: ttbuildCommand(android) }, wait: { ...receipt, command: ttbuildCommand(android) },
    fetch: { artifact: apk, sha256: fileDigest(apk), jobId: '700' } } };
  const proof = path.join(run.root, 'proof.json'); fs.writeFileSync(proof, JSON.stringify(proofState));
  const request = { action: 'install', device: 's21', project: config.project, task: config.task, bundle: config.bundle, artifact: apk, sha256: fileDigest(apk) };
  assert.equal(readUnattendedProof(proof, request).hostSha, p.sha);
  for (const changes of [{ task: 'another' }, { project: 'another' }, { device: 'iphone11' }, { bundle: 'org.other.fixture' }, { action: 'launch' }, { sha256: 'a'.repeat(64) }])
    assert.throws(() => readUnattendedProof(proof, { ...request, ...changes }));

  const failedDir = path.join(dir, 'failed-patches'); fs.mkdirSync(failedDir);
  const patch = fs.readFileSync(path.join(patches, fs.readdirSync(patches)[0]), 'utf8').replace(/ baseline\n/, ' conflicting baseline\n');
  fs.writeFileSync(path.join(failedDir, '0001-conflict.patch'), patch);
  const failCalls = [], failRun = new TikTokPipeline({ ...config, task: 'fixture-failed', patches: failedDir, out: path.join(dir, 'failed') },
    { print: () => {}, exec: async (exe, args, opts) => { failCalls.push(args); return execute(exe, args, opts); } });
  await assert.rejects(failRun.run('prepare'), /failed/);
  assert.ok(failCalls.some(args => args[0] === 'am' && args[1] === '--abort'));
  assert.ok(!failCalls.some(args => args[0] === 'push'));
  assert.equal(git(['rev-parse', 'HEAD'], path.join(failRun.root, 'host-worktree')), baseSha);
  assert.equal(fs.existsSync(failRun.file + '.lock'), false);

  // Pending comment writes recover from readback and never post again.
  const recoveryState = JSON.parse(fs.readFileSync(run.file)); delete recoveryState.steps.build;
  recoveryState.buildIntent = b; fs.writeFileSync(run.file, JSON.stringify(recoveryState));
  const recovered = new TikTokPipeline(config, { print: () => {}, exec: async (exe, args, opts) => {
    if (exe === 'bytedcli' && args.slice(2, 6).join(' ') === 'codebase mr comment list') return JSON.stringify({ data: { items: [{ id: 99, body: b.command, create_time: b.notBefore }] } });
    if (exe === 'bytedcli' && args.includes('create')) throw Error('recovery reposted a comment');
    return fakeCLI(exe, args, opts);
  } });
  await recovered.run('build'); assert.equal(recovered.state.steps.build.commentId, '99');

  console.log('TikTok unattended pipeline scenarios passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
