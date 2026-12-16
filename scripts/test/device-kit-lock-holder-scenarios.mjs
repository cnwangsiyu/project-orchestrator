import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

await withDeviceFixture(async ({ res, env, context, dir, update, calls, setupAndroidAccount, lease, short, apk, digest, readOnlyUrl }) => {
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
      child.on('close', (status, signal) => { live.delete(child); resolve({ status, signal, stdout, stderr }); });
    });
    result.child = child; child.finished = result;
    return result;
  };
  const waitStarted = async (file, running) => {
    // Allow for CLI preflight under load; this watchdog does not measure lock timing.
    const deadline = performance.now() + 60_000;
    let finished;
    running.then(result => { finished = result; }, error => { finished = { stderr: error.message }; });
    for (;;) {
      if (finished) assert.fail(`${path.basename(file)}: controller exited during startup: ${finished.stderr || finished.stdout || finished.signal || finished.status}`);
      if (fs.existsSync(file)) return;
      assert.ok(performance.now() < deadline, `${path.basename(file)}: timed out waiting for native dispatch`);
      await delay(50);
    }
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
  const startLogs = async name => {
    const start = path.join(dir, `${name}-start.txt`);
    // Never release fake logcat normally; each scenario interrupts it.
    update({ logStartFile: start, logReleaseFile: path.join(dir, `${name}-release`) });
    const running = command('logs', ...androidApproved, '--seconds', '120', '--out', path.join(dir, `${name}.log`));
    await waitStarted(start, running);
    return { running };
  };
  try {
    const { running: logs } = await startLogs('readers');
    const first = JSON.parse(fs.readFileSync(lockFile));
    assert.match(first.leaseGeneration, /^[a-f0-9]{64}$/);
    assert.equal(first.holders[0].action, 'logs');
    assert.equal(first.holders[0].mode, 'passive');
    const before = calls().length;
    for (const [option, value] of [['--project', 'another-project'], ['--task', 'another-task']]) {
      const foreign = await command('open-url', ...androidApproved, option, value, '--url', readOnlyUrl);
      assert.equal(JSON.parse(foreign.stdout).status, 'LEASE_REQUIRED');
    }
    assert.equal(calls().length, before);
    // Keep the previous controller from observing the lease change while the
    // new generation attempts admission with the same holder/project/task.
    assert.equal(first.holders[0].pid, logs.child.pid);
    assert.ok(logs.child.kill('SIGSTOP'), 'passive holder exited before lease replacement');
    try {
      lease('s21', { start: short() - 60 });
      busy(await command('open-url', ...androidApproved, '--url', readOnlyUrl), 'logs', 'passive');
      assert.equal(calls().length, before, 'a new lease generation dispatched under a passive holder');
    } finally { logs.child.kill('SIGCONT'); }
    assert.match(JSON.parse((await logs).stdout).status, /^LEASE_/);
    pass(await command('open-url', ...androidApproved, '--url', readOnlyUrl));

    // A card-approved install admits passive logs, but blocks another mutation
    // and both shared diagnostic verbs. Report the actual blocking holder.
    const installStart = path.join(dir, 'install-start.txt');
    const installRelease = path.join(dir, 'install-release');
    update({ installStartFile: installStart, installReleaseFile: installRelease });
    const installing = command('install', ...install);
    await waitStarted(installStart, installing);
    const { running: duringInstall } = await startLogs('during-install');
    const exclusiveBefore = calls().length;
    const exclusiveBlocked = await Promise.all([
      command('launch', ...androidApproved),
      command('screenshot', ...androidApproved, '--out', path.join(dir, 'exclusive.png')),
      command('dumpsys', ...androidApproved, '--service', 'package', '--out', path.join(dir, 'exclusive.txt')),
    ]);
    for (const result of exclusiveBlocked) busy(result, 'install', 'exclusive');
    assert.equal(calls().length, exclusiveBefore, 'an active operation dispatched during install');
    assert.ok(duringInstall.child.kill('SIGTERM'), 'passive capture exited before the contention checks finished');
    const cancelled = await duringInstall;
    assert.notEqual(cancelled.status, 0);
    assert.equal(JSON.parse(cancelled.stdout).status, 'CANCELLED');
    fs.writeFileSync(installRelease, '');
    pass(await installing);

    // Killing the controller releases its guard, stops its owned native group,
    // and allows a fresh exclusive operation without stale holder metadata.
    const { running: killed } = await startLogs('killed');
    const old = JSON.parse(fs.readFileSync(lockFile)).holders.find(row => row.action === 'logs');
    assert.ok(old);
    assert.equal(old.pid, killed.child.pid);
    assert.ok(killed.child.kill('SIGKILL'), 'passive holder exited before the kill');
    assert.equal((await killed).signal, 'SIGKILL');
    pass(await command('screen-state'));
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
