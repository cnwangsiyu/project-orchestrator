import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { connectivityRoutes, networkRoutes } from '../res/device-netroute.mjs';
import { platform } from '../res/device-platform.mjs';
import { withDeviceFixture } from './fixtures/device-kit.mjs';

const wifi = (id, proxy = '') => `  NetworkAgentInfo{network{${id}} lp{{InterfaceName: wlan0 Routes: []${proxy}}} nc{[ Transports: WIFI Capabilities: INTERNET]}}`;
const networks = (...lines) => ['Active default network: 105', 'Current Networks:', ...lines, 'Network Requests:'].join('\n');
assert.deepEqual(connectivityRoutes(networks(wifi(105, ' HttpProxy: [192.0.2.5] 8080 xl=example.test'), wifi(106),
  '  NetworkAgentInfo{network{110} lp{{InterfaceName: tun0 Routes: []}} nc{[ Transports: WIFI|VPN Capabilities: INTERNET]}}')),
{ wifiProxy: { host: '192.0.2.5', port: 8080 }, activeVpn: true });
assert.deepEqual(connectivityRoutes(networks(wifi(102), wifi(103))), { wifiProxy: 'UNVERIFIED', activeVpn: false });
assert.deepEqual(connectivityRoutes('not a connectivity dump'), { wifiProxy: 'UNVERIFIED', activeVpn: 'UNVERIFIED' });

await withDeviceFixture(async ({ res, env, by, project, task, dir, lease, command, pass, blocked, update, read, calls }) => {
  const run = (...args) => spawnSync(res, args, { env, cwd: dir, timeout: 30_000, encoding: 'utf8' });
  const take = () => run('take', 's21', '--by', by, '--project', project, '--task', task, '--for', 'fixtures', '--pid', String(process.pid), '--until', '+5m');
  const giveBack = () => run('return', 's21', '--by', by);
  const device = platform({ platform: 'android' }, 'FAKEANDROID', async (_exe, args) => {
    const result = spawnSync(env.RES_ADB, args, { env, cwd: dir, timeout: 4000 });
    return { code: result.status, timedOut: !!result.error, stdout: result.stdout, stderr: result.stderr };
  });
  const routes = networkRoutes(device, 'FAKEANDROID');
  blocked('LEASE_REQUIRED', 'netroute', 's21');
  blocked('DEVICE_FORBIDDEN', 'netroute', 'iphone15pm');
  const baseline = take();
  assert.equal(baseline.status, 0, baseline.stderr);
  assert.match(baseline.stderr, /netroute at take CLEAN/);
  const snapshotPath = path.join(dir, 'locks/s21.d/netroute.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(snapshotPath)).fields.adbForward, []);
  const before = command('netroute', 's21');
  assert.equal(before.status, 0, before.stderr);
  assert.equal(before.stderr.trim(), 'CLEAN');
  assert.equal(JSON.parse(before.stdout).fields.http_proxy, null);

  await routes.setGlobalHttpProxy('127.0.0.1', 8888);
  await device.shell(['settings', 'delete', 'global', 'http_proxy']);
  assert.equal(read().netroute.activeGlobal, '127.0.0.1:8888');
  const dirty = pass('netroute', 's21');
  assert.equal(dirty.verdict, 'NOT_CLEAN');
  assert.equal(dirty.fields.http_proxy, null);
  assert.deepEqual(dirty.notClean, ['global_http_proxy_host', 'global_http_proxy_port']);
  const sameTake = take();
  assert.equal(sameTake.status, 0, sameTake.stderr);
  assert.equal(JSON.parse(fs.readFileSync(snapshotPath)).fields.global_http_proxy_host, null);
  const refused = giveBack();
  assert.equal(refused.status, 7, refused.stderr);
  assert.match(refused.stderr, /res device netroute s21 --clear --by/);
  assert.ok(fs.existsSync(snapshotPath));
  assert.ok(!fs.readFileSync(path.join(dir, 'log.tsv'), 'utf8').includes('\treturn\ts21\t'));

  const stateReceipt = path.join(dir, 'state-receipt.json'), handBackReceipt = path.join(dir, 'hand-back.json');
  assert.equal(pass('safe-state', 's21', '--receipt', stateReceipt).netroute.verdict, 'NOT_CLEAN');
  blocked('NETROUTE_NOT_CLEAN', 'hand-back', 's21', '--state-receipt', stateReceipt, '--receipt', handBackReceipt);
  assert.ok(!fs.existsSync(handBackReceipt));
  update({ netroute: { ...read().netroute,
    reverse: ['UsbFfs tcp:5600 tcp:5601'], forward: ['FAKEANDROID tcp:5700 tcp:5701', 'OTHERDEVICE tcp:5800 tcp:5801'] } });
  const offset = calls().length;
  const cleaned = pass('netroute', 's21', '--clear');
  assert.equal(cleaned.verdict, 'CLEAN');
  assert.deepEqual(cleaned.removed, [{ direction: 'reverse', local: 'tcp:5600', remote: 'tcp:5601' },
    { direction: 'forward', local: 'tcp:5700', remote: 'tcp:5701' }]);
  assert.equal(read().netroute.activeGlobal, null);
  assert.deepEqual(read().netroute.settings, { http_proxy: ':0' });
  assert.deepEqual(read().netroute.forward, ['OTHERDEVICE tcp:5800 tcp:5801']);
  assert.deepEqual(calls().slice(offset).map(row => row.args[3]).filter(value => /^'settings' '(put|delete)'/.test(value ?? '')), [
    "'settings' 'put' 'global' 'http_proxy' ':0'",
    ...['global_http_proxy_host', 'global_http_proxy_port', 'global_http_proxy_exclusion_list', 'global_proxy_pac_url']
      .map(key => `'settings' 'delete' 'global' '${key}'`),
  ]);
  assert.equal(pass('hand-back', 's21', '--state-receipt', stateReceipt, '--receipt', handBackReceipt).netroute.verdict, 'CLEAN');
  assert.ok(!fs.existsSync(snapshotPath));

  const originalForward = 'FAKEANDROID tcp:5700 tcp:5701';
  update({ cellular: true, netroute: { forward: [originalForward], settings: { private_dns_mode: 'hostname', private_dns_specifier: 'dns.example.test' } } });
  const second = take(); assert.equal(second.status, 0, second.stderr);
  const secondState = path.join(dir, 'second-snapshot.json');
  pass('safe-state', 's21', '--snapshot', secondState);
  await routes.setGlobalHttpProxy('127.0.0.1', 8888);
  update({ netroute: { ...read().netroute, forward: [originalForward, 'FAKEANDROID tcp:5900 tcp:5901'] } });
  const restored = pass('safe-state', 's21', '--restore', secondState);
  assert.equal(restored.netroute.verdict, 'CLEAN');
  assert.deepEqual(read().netroute.forward, [originalForward]);
  assert.equal(read().netroute.settings.private_dns_specifier, 'dns.example.test');

  update({ netroute: { ...read().netroute, forward: ['FAKEANDROID tcp:5700 tcp:5999'],
    connectivity: networks(wifi(105, ' HttpProxy: [192.0.2.8] 3128'),
      '  NetworkAgentInfo{network{110} lp{{InterfaceName: tun0 Routes: []}} nc{[ Transports: VPN Capabilities: INTERNET]}}'),
    settings: { ...read().netroute.settings, always_on_vpn_app: 'com.example.vpn' } } });
  const partial = command('netroute', 's21', '--clear');
  assert.equal(partial.status, 1, partial.stderr);
  const remaining = JSON.parse(partial.stdout);
  assert.deepEqual(remaining.removed, []);
  assert.ok(['wifiProxy', 'activeVpn', 'always_on_vpn_app', 'adbForward'].every(key => remaining.notClean.includes(key)));
  assert.equal(giveBack().status, 7);
  update({ netroute: { ...read().netroute, connectivity: 'offline', forward: [originalForward],
    settings: { private_dns_mode: 'hostname', private_dns_specifier: 'dns.example.test' }, unreadable: ['global_http_proxy_host'] } });
  const unverified = giveBack();
  assert.equal(unverified.status, 0, unverified.stderr);
  assert.match(unverified.stderr, /netroute at return UNVERIFIED\(/);

  lease('s21'); // A lease created before this kit has no verified tunnel inventory.
  update({ netroute: { forward: [originalForward] } });
  const noSnapshot = command('netroute', 's21', '--clear');
  assert.equal(noSnapshot.status, 1, noSnapshot.stderr);
  assert.deepEqual(read().netroute.forward, [originalForward]);
  await routes.setGlobalHttpProxy('127.0.0.1', 8888);
  update({ netroute: { ...read().netroute, rejectReset: true } });
  const resetRejected = command('netroute', 's21', '--clear');
  assert.equal(resetRejected.status, 1, resetRejected.stderr);
  assert.deepEqual(JSON.parse(resetRejected.stdout).failed, ['reset http_proxy']);
  assert.equal(read().netroute.activeGlobal, '127.0.0.1:8888');

  const endpoint = path.join(dir, 'locks/.device-kit-endpoint-s21.lock');
  const lock = spawn('python3', ['-B', '-c', 'import fcntl,sys; f=open(sys.argv[1]); fcntl.flock(f,fcntl.LOCK_EX); print("held",flush=True); sys.stdin.read()', endpoint]);
  try {
    await once(lock.stdout, 'data');
    const busy = giveBack();
    assert.equal(busy.status, 2, busy.stderr);
    assert.match(busy.stderr, /transport busy/);
  } finally { lock.stdin.end(); await once(lock, 'close'); }

  for (const id of ['iphone11', 'iphone8']) {
    lease(id);
    const start = calls().length;
    const { verdict, fields } = pass('netroute', id);
    assert.equal(verdict, 'UNVERIFIED');
    assert.ok(Object.values(fields).every(field => field === 'UNVERIFIED'));
    blocked('DEVICE_UNSUPPORTED', 'netroute', id, '--clear');
    assert.deepEqual(calls().slice(start), []);
  }
});
console.log('device kit netroute scenarios passed');
