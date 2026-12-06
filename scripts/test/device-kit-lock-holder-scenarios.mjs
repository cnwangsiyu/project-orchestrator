import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

await withDeviceFixture(async ({ res, env, context, dir, update, calls, setupAndroidAccount, apk, digest, readOnlyUrl }) => {
  const { androidApproved, androidAccount, androidInstallCard } = setupAndroidAccount();
  const live = new Set();
  const command = (verb, ...args) => {
    const scoped = context.filter((value, i) => !args.includes(context[i - i % 2]));
    const child = spawn(res, ['device', verb, 's21', ...scoped, ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    const result = new Promise((resolve, reject) => {
      let stdout = '', stderr = '';
      child.stdout.on('data', bytes => { stdout += bytes; });
      child.stderr.on('data', bytes => { stderr += bytes; });
      child.on('error', reject);
      child.on('close', status => { live.delete(child); resolve({ status, stdout, stderr }); });
    });
    result.child = child; child.finished = result;
    return result;
  };
  const waitFile = async file => {
    const until = Date.now() + 10000;
    while (!fs.existsSync(file)) { assert.ok(Date.now() < until); await delay(50); }
  };
  const pass = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
  const busy = (result, holder, mode, reason = 'transport-busy') => {
    assert.notEqual(result.status, 0);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.status, 'DEVICE_BUSY');
    assert.equal(receipt.details.holder, holder);
    assert.equal(receipt.details.mode, mode);
    assert.equal(receipt.details.reason, reason);
    assert.ok(Date.parse(receipt.details.since));
    assert.match(result.stderr, new RegExp(`held by ${holder} \\(${mode}\\) since`));
    return receipt;
  };
  const lockFile = path.join(dir, 'locks/.device-kit-endpoint-s21.lock');
  const install = [...androidAccount, '--approved-card', androidInstallCard, '--artifact', apk, '--sha256', digest()];
  try {
    const logStart = path.join(dir, 'readers-start.txt');
    update({ logStartFile: logStart, logHoldMs: 40000 });
    const logs = command('logs', ...androidApproved, '--seconds', '45', '--out', path.join(dir, 'readers.log'));
    await waitFile(logStart);
    const first = JSON.parse(fs.readFileSync(lockFile));
    assert.match(first.generation, /^[a-f0-9]{64}$/);
    assert.equal(first.holders[0].action, 'logs');
    assert.equal(first.holders[0].mode, 'shared');
    const before = calls().length;
    for (const [option, value] of [['--project', 'another-project'], ['--task', 'another-task']]) {
      const foreign = await command('logs', ...androidApproved, option, value, '--out', path.join(dir, value + '.log'));
      assert.equal(JSON.parse(foreign.stdout).status, 'LEASE_REQUIRED');
    }
    assert.equal(calls().length, before);
    const blocked = await Promise.all([
      command('install', ...install),
      command('tap', ...androidApproved, '--element-text', 'Play'),
      command('keyevent', ...androidApproved, '--key', 'BACK'),
      command('open-url', ...androidApproved, '--url', readOnlyUrl),
    ]);
    for (const result of blocked) busy(result, 'logs', 'shared');
    assert.equal(calls().length, before, 'a mutating command dispatched under a shared reader');
    logs.child.kill('SIGTERM'); await logs;

    // An actual exclusive install holder blocks both shared diagnostic verbs.
    const installStart = path.join(dir, 'install-start.txt');
    update({ installStartFile: installStart, installHoldMs: 22000, logHoldMs: 0 });
    const installing = command('install', ...install);
    await waitFile(installStart);
    const exclusiveBefore = calls().length;
    const exclusiveBlocked = await Promise.all([
      command('logs', ...androidApproved, '--seconds', '1', '--out', path.join(dir, 'exclusive.log')),
      command('dumpsys', ...androidApproved, '--service', 'package', '--out', path.join(dir, 'exclusive.txt')),
    ]);
    for (const result of exclusiveBlocked) busy(result, 'install', 'exclusive');
    assert.equal(calls().length, exclusiveBefore, 'a shared read dispatched during install');
    pass(await installing);

    // Killing the controller releases its guard, stops its owned native group,
    // and allows a fresh exclusive operation without stale holder metadata.
    const killedStart = path.join(dir, 'killed-start.txt');
    update({ logStartFile: killedStart, logHoldMs: 30000, installHoldMs: 0 });
    const killed = command('logs', ...androidApproved, '--seconds', '45', '--out', path.join(dir, 'killed.log'));
    await waitFile(killedStart);
    const old = JSON.parse(fs.readFileSync(lockFile)).holders.find(row => row.action === 'logs');
    assert.ok(old);
    process.kill(old.pid, 'SIGKILL');
    await killed;
    pass(await command('terminate', ...androidApproved));
    const recovered = JSON.parse(fs.readFileSync(lockFile));
    assert.ok(!recovered.holders.some(row => row.id === old.id));
    assert.equal(recovered.holders.length, 0);
    assert.ok(!fs.existsSync(path.join(dir, 'killed.log')));
  } finally {
    for (const child of live) child.kill('SIGTERM');
    await Promise.allSettled([...live].map(child => child.finished));
  }
});
console.log('device-kit lock-holder scenarios passed');
