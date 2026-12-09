import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { TikTokPipeline, parseArgs, ttbuildCommand, carrierRepository, parseReceipt, hostReceipt, deviceCommands, execute, help, iosMBuildSelectors, ttbuildForcesCoverage, buildPackageArgs } from '../tiktok-unattended.mjs';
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
fs.writeFileSync(path.join(remote, 'hooks/pre-receive'), '#!/bin/sh\nwhile read oldsha newsha branchref; do case "$branchref" in *[A-Z]*) exit 1 ;; esac; done\n', { mode: 0o755 });

const config = { platform: 'ios', repo, base: 'baseline', patches, task: 'Fixture-Prepare', out: path.join(dir, 'run'),
  group: 'fixture', 'project-id': '123', 'codebase-repo': 'fixture/host', target: 'm',
  'patch-repo': 'host', project: 'fixture', device: 'iphone11',
  bundle: 'com.zhiliaoapp.musically.ep', name: 'Fixture' };
try {
  for (const task of ['../main', 'main/other', 'x..y', '-x', 'x.lock', 'x\n']) assert.throws(() => unattendedBranch(task));
  assert.equal(unattendedBranch('T123-test'), 'unattended/t123-test');
  assert.equal(unattendedBranch('R-TIKTOK-PIPELINE'), 'unattended/r-tiktok-pipeline');
  for (const device of ['iphone15promax', 'iphone15-pro-max', 'ipad-air', 'dora-ios', 'another']) assert.throws(() => unattendedDevice('ios', device));
  assert.throws(() => unattendedDevice('android', 'iphone11'));
  assert.throws(() => parseArgs(['run', '--arg', 'anything']));
  assert.throws(() => ttbuildCommand({ ...config, dependency: ['effectsdk=main | ttbuild ios pack -t t'] }));
  assert.throws(() => ttbuildCommand(config), /SDK-repo changes only/);
  assert.throws(() => new TikTokPipeline({ ...config, 'host-build': 'ttbuild' }), /SDK-repo changes only/);
  assert.equal(carrierRepository(), 'ies/tiktok_vesdk');
  assert.equal(new TikTokPipeline(config).c['host-build'], 'package');
  assert.equal(new TikTokPipeline(config).c['carrier-repo'], undefined);
  const ep = iosMBuildSelectors({});
  assert.equal(ep.bundle, 'com.zhiliaoapp.musically.ep');
  assert.deepEqual(ep.env, { CUSTOM_CD_APP_NAME: 'Musically', CD_CHANNEL_NAME: 'Inhouse', TTX_BUILD_CONFIGURATION: 'InhouseRelease', CI_CODE_COVERAGE: '0' });
  const regular = iosMBuildSelectors({ 'build-configuration': 'Release' });
  assert.equal(regular.bundle, 'com.zhiliaoapp.musically');
  assert.equal(regular.env.TTX_BUILD_CONFIGURATION, 'Release');
  assert.equal(regular.env.CD_CHANNEL_NAME, 'Inhouse');
  for (const selectors of [ep, regular]) assert.deepEqual(iosMBuildSelectors({ bundle: selectors.bundle, 'build-configuration': selectors.configuration }), selectors);
  assert.throws(() => iosMBuildSelectors({ bundle: ep.bundle, 'build-configuration': 'Release' }), /an \.ep package requires InhouseRelease/);
  assert.throws(() => new TikTokPipeline({ ...config, 'build-configuration': 'Release' }), /an \.ep package requires InhouseRelease/);
  assert.deepEqual(iosMBuildSelectors({ bundle: regular.bundle }), regular, 'explicit regular bundle maps back to Release');
  assert.deepEqual(iosMBuildSelectors({ bundle: ep.bundle }), ep);
  assert.throws(() => iosMBuildSelectors({ bundle: regular.bundle, 'build-configuration': 'InhouseRelease' }), /--bundle must be/);
  assert.throws(() => iosMBuildSelectors({ 'build-configuration': 'Debug' }), /InhouseRelease or Release/);
  assert.equal(new TikTokPipeline({ ...config, bundle: undefined, 'build-configuration': 'Release' }).c.bundle, regular.bundle);
  assert.equal(new TikTokPipeline({ ...config, bundle: undefined }).c.bundle, ep.bundle);
  assert.deepEqual(parseArgs(['build', '--build-configuration', 'Release']).options, { 'build-configuration': 'Release' });
  assert.equal(ttbuildForcesCoverage(config), true, 'ttbuild -t m cannot produce a coverage-free M-package backend');
  assert.equal(ttbuildForcesCoverage({ ...config, target: 't' }), false);
  assert.equal(ttbuildForcesCoverage({ ...config, platform: 'android' }), false);
  for (const carrier of ['fixture/host', 'ugc/TikTok', 'ugc-android/TikTok', 'ies/vesdk', 'other/tiktok_vesdk']) {
    assert.throws(() => new TikTokPipeline({ ...config, 'carrier-repo': carrier }), /must be tiktok_vesdk/);
    assert.throws(() => ttbuildCommand({ ...config, 'patch-repo': 'vesdk', 'carrier-repo': carrier }), /must be tiktok_vesdk/);
  }
  assert.throws(() => ttbuildCommand({ ...config, 'patch-repo': 'vesdk', 'host-branch': 'alpha/48.1.0' }), /unattended/);
  const sdkConfig = { ...config, 'patch-repo': 'vesdk', 'host-branch': 'unattended/fixture-prepare', 'carrier-mr': '400', 'carrier-repo': 'ies/tiktok_vesdk' };
  assert.equal(ttbuildCommand(sdkConfig), 'ttbuild ios pack -t m -tb unattended/fixture-prepare -db vesdk=unattended/fixture-prepare');
  const pinnedConfig = { ...config, 'patch-repo': 'effectsdk', platform: 'android', device: 's21', target: 'MT', 'carrier-mr': '400',
    'sdk-version': ['vesdk=22.8.0.368_b0099ef9calpha.1-mt,effect=22.8.0_feat_1054_mt_202612080526_b0099ef9cc4'] };
  assert.equal(ttbuildCommand(pinnedConfig), 'ttbuild android pack -t MT -tb unattended/fixture-prepare -db effectsdk=unattended/fixture-prepare -dv vesdk=22.8.0.368_b0099ef9calpha.1-mt,effect=22.8.0_feat_1054_mt_202612080526_b0099ef9cc4');
  assert.deepEqual(parseArgs(['build', '--sdk-version', 'vesdk=22.8.0', '--sdk-version', 'effect=22.8.0_feat_1']).options['sdk-version'], ['vesdk=22.8.0', 'effect=22.8.0_feat_1']);
  for (const versions of [['vesdk=main | extra'], ['vesdk=22.8.0,'], ['vesdk=22.8.0', 'vesdk=22.9.0'], ['unknown=1.0'], ['effect=main/branch']])
    assert.throws(() => ttbuildCommand({ ...pinnedConfig, 'sdk-version': versions }));
  assert.throws(() => ttbuildCommand({ ...config, 'patch-repo': 'vesdk', 'sdk-version': ['vesdk=22.8.0'] }), /only for Android/);
  assert.throws(() => ttbuildCommand({ ...pinnedConfig, dependency: ['vesdk=main'] }), /duplicate/);
  assert.throws(() => new TikTokPipeline({ ...sdkConfig, 'host-build': 'auto-ci' }), /host-only/);
  assert.throws(() => new TikTokPipeline({ ...config, platform: 'android', target: 'MT', device: 's21', 'sdk-version': ['vesdk=22.8.0'], 'host-build': 'auto-ci' }), /ttbuild path/);
  assert.match(help, /host-only/);

  const commands = [], dry = new TikTokPipeline({ ...config, 'dry-run': true, out: path.join(dir, 'dry') },
    { exec: () => { throw Error('dry-run executed a command'); }, print: command => commands.push(command) });
  await dry.run('run');
  assert.equal(fs.existsSync(dry.root), false);
  for (const keyword of ['worktree', "'am'", "'push'", "'mr' 'create'", "'fetch'", 'tiktok-package-verify.py', "'install'", "'alert'", "'terminate'", "'screenshot'", "'hand-back'"])
    assert.ok(commands.some(command => command.includes(keyword)), `missing dry step ${keyword}`);
  assert.ok(!commands.some(command => /custom-fields|messages-send|uninstall|clear-data/.test(command)));
  const dryTrigger = commands.find(command => command.includes("'build-package'"));
  const expectedTrigger = ['bytedcli', '--no-auto-upgrade', '--json', ...buildPackageArgs('<HOST_BITS_MR>', config)].map(value => `'${value}'`).join(' ');
  assert.equal(dryTrigger, expectedTrigger, 'dry-run prints the exact installed Build Package invocation');
  assert.ok(!commands.some(command => command.includes("'comment'")));
  assert.ok(commands.some(command => command.includes("'--expected-bundle' 'com.zhiliaoapp.musically.ep'")));
  const releaseCommands = [];
  const releaseDry = new TikTokPipeline({ ...config, bundle: undefined, 'build-configuration': 'Release', out: path.join(dir, 'release-dry'), 'dry-run': true }, { print: c => releaseCommands.push(c) });
  await releaseDry.run('run');
  assert.ok(releaseCommands.some(c => c.includes('"TTX_BUILD_CONFIGURATION":"Release"')));
  assert.equal(releaseDry.c.bundle, 'com.zhiliaoapp.musically');
  const autoCommands = [];
  await new TikTokPipeline({ ...config, out: path.join(dir, 'auto-dry'), 'host-build': 'auto-ci', 'dry-run': true }, { print: c => autoCommands.push(c) }).run('run');
  assert.ok(!autoCommands.some(c => c.includes("'comment'")));
  assert.ok(autoCommands.some(c => c.includes("'packages'")));
  const sdkCommands = [];
  await new TikTokPipeline({ ...sdkConfig, out: path.join(dir, 'sdk-dry'), 'dry-run': true }, { print: c => sdkCommands.push(c) }).run('run');
  assert.ok(sdkCommands.some(c => c.includes("'comment' 'create'")));
  assert.ok(sdkCommands.some(c => c.includes('forces CI_CODE_COVERAGE=1')));
  const packageCommands = [];
  await new TikTokPipeline({ ...config, out: path.join(dir, 'package-dry'), 'dry-run': true, 'host-build': 'package' },
    { print: c => packageCommands.push(c) }).run('run');
  assert.ok(packageCommands.some(c => c.includes('build-package') && c.includes('CI_CODE_COVERAGE') && c.includes('"0"')));
  assert.ok(!packageCommands.some(c => c.includes("'comment' 'create'")));

  const calls = [], fakeCLI = async (exe, args, opts) => {
    calls.push({ exe, args, opts });
    if (exe !== 'bytedcli') return execute(exe, args, opts);
    const shape = args.slice(2, 6).join(' ');
    if (shape.startsWith('bits mr search')) return JSON.stringify({ data: { total: 0, showing: 0, items: [] } });
    if (shape.startsWith('bits mr create')) return JSON.stringify({ data: { mr_id: 300 } });
    if (shape.startsWith('bits mr packages')) return JSON.stringify({ data: [{ packages: [{ job_url: 'https://bits.example/job?jobId=699' }] }] });
    if (shape.startsWith('bits mr build-package')) return JSON.stringify({ data: { dry_run: false, mr_id: 300, project_id: '123', mr_iid: 42, response: { code: 0 } } });
    if (shape.startsWith('bits client workflow pipeline')) return JSON.stringify({ data: args.at(-1) === '400'
      ? { iid: 42, source_branch: 'test/carrier' }
      : { iid: 42, from_branch: run.state.steps.prepare.branch, last_commit_id: run.state.steps.prepare.sha } });
    if (shape.startsWith('codebase mr get')) return JSON.stringify({ data: { wip: true, source_branch: 'test/carrier' } });
    if (shape.startsWith('codebase mr comment list')) return JSON.stringify({ data: { items: [] } });
    if (shape.startsWith('codebase mr comment create')) return JSON.stringify({ data: { id: 99 } });
    throw Error(`unexpected CLI fixture command ${shape}`);
  };
  const autoConfig = { ...config, 'host-build': 'auto-ci' };
  const run = new TikTokPipeline(autoConfig, { exec: fakeCLI, print: () => {} });
  await run.run('prepare');
  assert.equal(git(['rev-parse', 'HEAD'], repo), baseSha, 'source checkout unchanged');
  assert.equal(git(['--git-dir', remote, 'rev-parse', 'refs/heads/unattended/fixture-prepare'], dir), run.state.steps.prepare.sha);
  assert.match(fs.readFileSync(path.join(run.state.steps.prepare.worktree, 'placeholder.txt'), 'utf8'), /compiled placeholder flag/);
  await run.run('mr'); await run.run('build');
  const creates = calls.filter(c => c.exe === 'bytedcli' && c.args.includes('create'));
  assert.equal(creates.length, 1);
  assert.ok(!creates[0].args.includes('--custom-fields')); assert.ok(creates[0].args.includes('--wip'));
  assert.equal(run.state.steps.build.route, 'host-auto-ci');
  const resumed = new TikTokPipeline(autoConfig, { exec: fakeCLI, print: () => {} });
  await resumed.run('build'); assert.equal(calls.filter(c => c.exe === 'bytedcli' && c.args.includes('create')).length, 1);
  assert.throws(() => new TikTokPipeline({ ...config, device: 'iphone8' }), /bound/);
  assert.throws(() => new TikTokPipeline({ ...config, task: 'main/escape' }), /bound/);

  const p = run.state.steps.prepare, hostBuild = run.state.steps.build;
  const host = new TikTokPipeline({ ...config, out: path.join(dir, 'host-package') }, { exec: fakeCLI, print: () => {} });
  host.state.steps = { prepare: p, mr: run.state.steps.mr };
  await host.run('build');
  assert.equal(host.state.steps.build.route, 'host-package');
  assert.equal(host.state.steps.build.bitsMr, '300');
  assert.equal(host.state.steps.build.pipelineId, undefined, 'installed CLI need not return a pipeline ID');
  assert.deepEqual(host.state.steps.build.baselineJobIds, ['699']);
  assert.equal(host.state.steps.build.coverageRequested, '0');
  const hostTrigger = calls.find(c => c.exe === 'bytedcli' && c.args[4] === 'build-package');
  assert.deepEqual(hostTrigger.args, ['--no-auto-upgrade', '--json', ...buildPackageArgs('300', config)]);
  const beforeResume = calls.filter(c => c.args.includes('build-package')).length;
  await new TikTokPipeline({ state: host.file }, { exec: fakeCLI, print: () => {} }).run('build');
  assert.equal(calls.filter(c => c.args.includes('build-package')).length, beforeResume, 'completed package trigger is not resent');
  assert.throws(() => new TikTokPipeline({ state: host.file, 'build-configuration': 'Release' }), /bound/);
  const uncertain = new TikTokPipeline({ ...config, out: path.join(dir, 'uncertain-package') }, { exec: fakeCLI, print: () => {} });
  uncertain.state.steps = { prepare: p, mr: run.state.steps.mr };
  uncertain.state.hostTriggerPending = true;
  const beforeUncertain = calls.length;
  await assert.rejects(uncertain.run('build'), /previous host trigger uncertain/);
  assert.ok(!calls.slice(beforeUncertain).some(c => c.args.includes('build-package')));
  const unconfirmed = new TikTokPipeline({ ...config, out: path.join(dir, 'unconfirmed-package') }, { print: () => {}, exec: async (exe, args, opts) => {
    if (exe === 'bytedcli' && args.includes('build-package')) return JSON.stringify({ data: { dry_run: false, mr_id: 301, project_id: '123', mr_iid: 42 } });
    return fakeCLI(exe, args, opts);
  } });
  unconfirmed.state.steps = { prepare: p, mr: run.state.steps.mr };
  await assert.rejects(unconfirmed.run('build'), /identity\/outcome unconfirmed/);
  assert.equal(unconfirmed.state.hostTriggerPending, true);
  const pinned = new TikTokPipeline({ ...pinnedConfig, out: path.join(dir, 'pinned-carrier') }, { exec: fakeCLI, print: () => {} });
  pinned.state.steps = { prepare: p, mr: run.state.steps.mr };
  await pinned.run('build');
  assert.equal(pinned.state.steps.build.command, ttbuildCommand(pinnedConfig));
  for (const [label, changes, view] of [['missing', { 'carrier-mr': undefined }, {}],
    ['not-wip', { 'carrier-mr': '400' }, { wip: false, source_branch: 'test/carrier' }],
    ['mismatch', { 'carrier-mr': '400' }, { wip: true, source_branch: 'wrong' }]]) {
    const refusedCalls = [];
    const refused = new TikTokPipeline({ ...sdkConfig, ...changes, out: path.join(dir, `refused-${label}`) }, { print: () => {}, exec: async (exe, args, opts) => {
      refusedCalls.push(args);
      if (exe === 'bytedcli' && args.slice(2, 5).join(' ') === 'codebase mr get') return JSON.stringify({ data: view });
      return fakeCLI(exe, args, opts);
    } });
    refused.state.steps = { prepare: p, mr: run.state.steps.mr };
    await assert.rejects(refused.run('build'), /carrier|linkage/);
    assert.ok(!refusedCalls.some(args => args.includes('comment')), 'failed carrier precondition never reaches comments');
  }
  const sdk = new TikTokPipeline({ ...sdkConfig, out: path.join(dir, 'sdk-run') }, { exec: fakeCLI, print: () => {} });
  sdk.state.steps = { prepare: p, mr: run.state.steps.mr };
  await sdk.run('build');
  const trigger = calls.find(c => c.exe === 'bytedcli' && c.args.slice(2, 6).join(' ') === 'codebase mr comment create' && c.args.at(-1) === ttbuildCommand(sdkConfig));
  assert.deepEqual(trigger.args.slice(-2), ['--body', ttbuildCommand(sdkConfig)]);
  const b = sdk.state.steps.build;
  assert.equal(b.coverageForced, '1');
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

  const url = 'https://voffline.example.bytedance.net/TikTok.ipa';
  const job = { name: 'build_m', status: 'success', projectCommit: p.sha, projectBranch: p.branch, jobId: 700, pipelineId: 900, artifacts: [{ url }] };
  const packages = [{ packages: [{ project_id: '123', iid: 42, commit_id: p.sha, create_time: (hostBuild.notBefore + 1000) / 1000,
    job_url: 'https://bits.bytedance.net/job?jobId=700', package_url: url, package_name: 'MusicallyInhouseRelease' }] }];
  const hostExpected = { ...hostBuild, projectId: '123', platform: 'ios' };
  assert.equal(hostReceipt(job, packages, hostExpected).jobId, '700');
  assert.equal(hostReceipt(job, packages, { ...hostExpected, baselineJobIds: ['700'] }), null, 'pre-trigger jobs cannot satisfy a new Build Package');
  const hostWait = new TikTokPipeline({ state: host.file }, { print: () => {}, exec: async (exe, args) => {
    assert.equal(exe, 'bytedcli');
    const shape = args.slice(2, 6).join(' ');
    if (shape.startsWith('bits client workflow pipeline')) return JSON.stringify({ data: { jobs: [job] } });
    if (shape.startsWith('bits mr packages')) return JSON.stringify({ data: [{ packages: [{ ...packages[0].packages[0], create_time: (host.state.steps.build.notBefore + 1000) / 1000 }] }] });
    if (shape.startsWith('bits client workflow job')) return JSON.stringify({ data: job });
    throw Error('unexpected package wait command');
  } });
  await hostWait.run('wait');
  assert.equal(hostWait.state.steps.wait.jobId, '700');
  assert.equal(hostWait.state.steps.wait.pipelineId, '900');
  assert.equal(hostWait.state.steps.wait.hostSha, p.sha);
  for (const change of [{ projectCommit: 'a'.repeat(40) }, { status: 'failed' }, { jobId: 701 }]) assert.equal(hostReceipt({ ...job, ...change }, packages, hostExpected), null);
  assert.equal(hostReceipt(job, packages, { ...hostExpected, iid: '43' }), null);
  assert.equal(hostReceipt(job, packages, { ...hostExpected, notBefore: hostBuild.notBefore + 2000 }), null);

  const apk = path.join(run.root, 'fixture.apk'); fs.writeFileSync(apk, 'fixture package bytes');
  const android = { ...config, platform: 'android', target: 'tiktok', device: 's21', by: 'fixture' };
  const androidCommands = deviceCommands(android, apk, fileDigest(apk), run.file, path.join(run.root, 'evidence.png'));
  assert.ok(androidCommands.install[0].includes('--no-auto-alerts'));
  assert.ok(androidCommands.install[0].includes('--unattended-proof'));
  assert.ok(!Object.values(androidCommands).flat().some(row => row.includes('uninstall') || row.includes('--fresh-container') || row.includes('--arg') || row.includes('--env')));

  const verified = { passed: true, platform: 'android', artifact: apk, sha256: fileDigest(apk), marker: { checked: true, passed: true },
    coverage: { checked: true, passed: true }, androidBuildConfig: { checked: true, passed: true } };
  const proofState = { schema: 2, config: android, steps: { prepare: p,
    build: hostBuild, wait: { ...receipt, command: hostBuild.command, bitsMr: hostBuild.bitsMr },
    fetch: { artifact: apk, sha256: fileDigest(apk), jobId: '700' }, verify: verified } };
  const proof = path.join(run.root, 'proof.json'); fs.writeFileSync(proof, JSON.stringify(proofState));
  const request = { action: 'install', device: 's21', project: config.project, task: config.task, bundle: config.bundle, artifact: apk, sha256: fileDigest(apk) };
  assert.equal(readUnattendedProof(proof, request).hostSha, p.sha);
  const pinnedProof = { ...proofState, config: pinned.c, steps: { ...proofState.steps, mr: run.state.steps.mr,
    build: pinned.state.steps.build, wait: { ...receipt, command: pinned.state.steps.build.command } } };
  fs.writeFileSync(proof, JSON.stringify(pinnedProof));
  assert.equal(readUnattendedProof(proof, request).hostSha, p.sha, 'Android -dv carrier route admits only verified bytes');
  for (const changes of [{ repo: 'fixture/host' }, { command: ttbuildCommand(pinnedConfig).replace(p.branch, 'alpha/v4810') }, { bitsMr: '300' }]) {
    fs.writeFileSync(proof, JSON.stringify({ ...pinnedProof, steps: { ...pinnedProof.steps, build: { ...pinnedProof.steps.build, ...changes } } }));
    assert.throws(() => readUnattendedProof(proof, request), /provenance/);
  }
  fs.writeFileSync(proof, JSON.stringify(proofState));
  delete proofState.steps.verify; fs.writeFileSync(proof, JSON.stringify(proofState));
  assert.throws(() => readUnattendedProof(proof, request), /verification/);
  proofState.steps.verify = verified; fs.writeFileSync(proof, JSON.stringify(proofState));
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
  const recoveryState = JSON.parse(fs.readFileSync(sdk.file)); delete recoveryState.steps.build;
  recoveryState.buildIntent = b; fs.writeFileSync(sdk.file, JSON.stringify(recoveryState));
  const recovered = new TikTokPipeline({ ...sdkConfig, out: sdk.root }, { print: () => {}, exec: async (exe, args, opts) => {
    if (exe === 'bytedcli' && args.slice(2, 6).join(' ') === 'codebase mr comment list') return JSON.stringify({ data: { items: [{ id: 99, body: b.command, create_time: b.notBefore }] } });
    if (exe === 'bytedcli' && args.includes('create')) throw Error('recovery reposted a comment');
    return fakeCLI(exe, args, opts);
  } });
  await recovered.run('build'); assert.equal(recovered.state.steps.build.commentId, '99');

  // Exercise the real stage controller with a fake device provider, including
  // durable return receipts and cancellation after the first failed install.
  async function deviceFlow(label, { failInstall = false, failReturn = false, warning = false } = {}) {
    const out = path.join(dir, label); fs.mkdirSync(out);
    const artifact = path.join(out, 'fixture.apk'); fs.writeFileSync(artifact, 'fixture bytes');
    const sha256 = fileDigest(artifact), file = path.join(out, 'unattended-state.json');
    const deviceConfig = { ...autoConfig, platform: 'android', target: 'tiktok', device: 's21' };
    const steps = { ...run.state.steps, wait: receipt, fetch: { artifact, sha256, jobId: '700' }, verify: { ...verified, artifact, sha256 } };
    delete steps.install; delete steps.grant; delete steps.launch;
    fs.writeFileSync(file, JSON.stringify({ schema: 2, config: deviceConfig, steps }));
    const actions = []; let held = false;
    const flow = new TikTokPipeline({ state: file }, { print: () => {}, exec: async (exe, args, opts) => {
      if (exe === 'git') return execute(exe, args, opts);
      if (path.basename(exe) === 'res') {
        actions.push(args[0]);
        if (args[0] === 'take') { held = true; return ''; }
        if (args[0] === 'return') { held = false; return ''; }
        if (args[0] === 'holder') return JSON.stringify({ state: held ? 'held' : 'free', mine: held ? 'yes' : 'no' });
        throw Error('unexpected resource action');
      }
      assert.equal(path.basename(args[0]), 'device.mjs');
      const action = args[1]; actions.push(action);
      if (action === 'install') {
        if (failInstall) throw Error('fixture install rejected');
        return JSON.stringify({ device: 's21', sha256 });
      }
      if (action === 'launch') return JSON.stringify({ device: 's21', foreground: true, alerts: [{ kind: 'runtime-permission', button: 'Allow' }] });
      if (action === 'alert') return JSON.stringify({ device: 's21', alerts: [] });
      if (action === 'terminate') return JSON.stringify({ device: 's21', stopped: true });
      if (action === 'screenshot') {
        fs.writeFileSync(args[args.indexOf('--out') + 1], 'fixture screen'); return JSON.stringify({ device: 's21' });
      }
      if (action === 'safe-state') {
        const result = { device: 's21', warnings: warning ? [{ kind: 'RADIO_UNVERIFIED' }] : [] };
        const dest = args[args.indexOf(args.includes('--snapshot') ? '--snapshot' : '--receipt') + 1];
        fs.writeFileSync(dest, JSON.stringify(result)); return JSON.stringify(result);
      }
      if (action === 'hand-back') {
        assert.ok(args.includes('--receipt'), 'hand-back always needs a new receipt path');
        if (failReturn) throw Error('fixture hand-back rejected before return');
        held = false;
        const result = { lease: 'free', radioWarnings: [] };
        fs.writeFileSync(args[args.indexOf('--receipt') + 1], JSON.stringify(result)); return JSON.stringify(result);
      }
      throw Error('unexpected fixture device action');
    } });
    if (failInstall || failReturn) await assert.rejects(flow.run('run'), /install rejected|cleanup UNVERIFIED/);
    else await flow.run('run');
    assert.equal(held, false, 'owned lease returned on success and failure');
    assert.equal(fs.existsSync(file + '.lock'), false);
    if (failInstall) {
      assert.ok(!actions.includes('launch') && !actions.includes('screenshot'), 'no downstream launch after failed install');
      assert.equal(flow.state.steps.install, undefined);
    } else if (failReturn) {
      assert.ok(actions.includes('return') && actions.filter(a => a === 'holder').length === 2);
      assert.equal(flow.state.deviceCleanup.status, 'UNVERIFIED');
      await assert.rejects(flow.run('run'), /previous device cleanup/);
    } else {
      assert.equal(flow.state.deviceCleanup.status, 'RETURNED');
      assert.equal(flow.state.deviceCleanup.baselineReadback, warning ? 'UNVERIFIED' : 'VERIFIED');
      assert.equal(flow.state.steps.grant.prompts[0].button, 'Allow');
      assert.ok(fs.existsSync(flow.state.steps.launch.screenshot));
    }
  }
  await deviceFlow('device-success');
  await deviceFlow('device-failure', { failInstall: true });
  await deviceFlow('device-return-failure', { failReturn: true });
  await deviceFlow('device-radio-warning', { warning: true });

  console.log('TikTok unattended pipeline scenarios passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
