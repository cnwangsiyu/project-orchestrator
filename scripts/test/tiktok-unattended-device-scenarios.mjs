import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withDeviceFixture } from './fixtures/device-kit.mjs';
import { deviceCommands, ttbuildCommand } from '../tiktok-unattended.mjs';
import { unattendedBranch } from '../lib/tiktok-unattended-proof.mjs';

withDeviceFixture(({ setupAndroidAccount, dir, task, project, by, apk, digest, env, register,
  pass, blocked, calls, update }) => {
  const { androidAccount } = setupAndroidAccount();
  const source = path.join(dir, 'source'); fs.mkdirSync(source);
  const git = args => {
    const result = spawnSync('git', args, { cwd: source, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git(['init', '-b', unattendedBranch(task)]);
  fs.writeFileSync(path.join(source, 'placeholder.txt'), 'compiled fixture flag\n');
  git(['add', 'placeholder.txt']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'placeholder']);
  const sha = git(['rev-parse', 'HEAD']);
  const config = { platform: 'android', task, project, device: 's21', bundle: env.FIXTURE_BUNDLE, target: 'tiktok', by, 'patch-repo': 'host' };
  const command = `host-ci ${unattendedBranch(task)} ${sha}`;
  const state = { schema: 2, config, steps: {
    prepare: { branch: unattendedBranch(task), sha, worktree: source },
    build: { command, route: 'host-auto-ci', branch: unattendedBranch(task), hostSha: sha, bitsMr: '400' },
    wait: { branch: unattendedBranch(task), hostSha: sha, command, bitsMr: '400', jobId: '700', version: '2.0', packageUrl: 'https://voffline.example.bytedance.net/TikTok.apk' },
    fetch: { artifact: apk, sha256: digest(), jobId: '700' },
    verify: { passed: true, sha256: digest(), artifact: apk, platform: 'android', marker: { checked: true, passed: true },
      coverage: { checked: true, passed: true }, androidBuildConfig: { checked: true, passed: true } },
  } };
  const file = path.join(dir, 'unattended-state.json');
  const write = () => fs.writeFileSync(file, JSON.stringify(state)); write();
  const install = [...androidAccount, '--artifact', apk, '--sha256', digest(), '--unattended-proof', file, '--no-auto-alerts'];
  assert.equal(pass('install', 's21', ...install).sha256, digest());
  const native = calls().filter(row => row.tool === 'adb' && row.args[2] === 'install');
  assert.equal(native.length, 1);
  assert.deepEqual(native[0].args.slice(2), ['install', '-r', apk], 'native S21 install is exactly install -r');
  assert.ok(!calls().some(row => row.tool === 'adb' && (row.args.includes('uninstall') || row.args.some(arg => /pm.*clear/.test(arg)))));
  state.config['host-build'] = 'ttbuild';
  state.config['patch-repo'] = 'effectsdk';
  state.config['carrier-repo'] = 'tiktok_vesdk';
  state.config['carrier-mr'] = '400';
  state.config['sdk-version'] = ['vesdk=22.8.0.368_b0099ef9calpha.1-mt'];
  const pinnedCommand = ttbuildCommand(state.config);
  state.steps.mr = { bitsMr: '300' };
  state.steps.build = { ...state.steps.build, route: 'sdk-ttbuild', repo: 'ies/tiktok_vesdk', command: pinnedCommand };
  state.steps.wait.command = pinnedCommand; write();
  assert.equal(pass('install', 's21', ...install).sha256, digest(), 'verified SDK -dv route is admitted');
  const pinnedNative = calls().filter(row => row.tool === 'adb' && row.args[2] === 'install');
  assert.equal(pinnedNative.length, 2);
  assert.deepEqual(pinnedNative[1].args.slice(2), ['install', '-r', apk]);
  assert.equal(pass('terminate', 's21', ...androidAccount, '--unattended-proof', file).stopped, true);
  // Existing launch guard still rejects all custom launch inputs.
  for (const flags of [['--arg', 'test'], ['--env', 'FIXTURE=test'], ['--activity', '.TestActivity']])
    blocked('PROTECTED_APP', 'launch', 's21', ...androidAccount, ...flags);
  const before = calls().filter(row => row.tool === 'adb' && row.args[2] === 'install').length;
  state.steps.verify.coverage.passed = false; write();
  blocked('PROTECTED_APP', 'install', 's21', ...install);
  state.steps.verify.coverage.passed = true;
  state.steps.verify.androidBuildConfig.passed = false; write();
  blocked('PROTECTED_APP', 'install', 's21', ...install);
  state.steps.verify.androidBuildConfig.passed = true;
  state.steps.wait.hostSha = 'a'.repeat(40); write();
  blocked('PROTECTED_APP', 'install', 's21', ...install);
  assert.equal(calls().filter(row => row.tool === 'adb' && row.args[2] === 'install').length, before);
  state.steps.wait.hostSha = sha; write();
  register('s21', 'another-project', '2.0/2');
  blocked('WRONG_OWNER', 'install', 's21', ...install);
  register('s21', project, '2.0/2');
  update({ androidAPK: 'foreign package bytes' });
  blocked('APP_GUARD_REFUSED', 'terminate', 's21', ...androidAccount, '--unattended-proof', file);
  // No state argument can make a forbidden device reach the kit executor.
  for (const device of ['iphone15-pro-max', 'ipad-air', 'another-device'])
    assert.throws(() => deviceCommands({ ...config, platform: 'ios', device }, apk, digest(), file, path.join(dir, 'screen.png')), /forbidden/);
});
console.log('TikTok unattended device scenarios passed');
