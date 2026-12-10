#!/usr/bin/env node
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
// Foreground supervisor with fake hub/proxy processes and local health only; no live account or install.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { hubDirectory, HUB_LOG_LIMIT, readHubDiagnostics, readHubState, writeHubLog } from '../lib/hub-state.mjs';
import { readHubRuntime } from '../lib/hub-revision.mjs';
import { formatReview, review } from '../resource-review.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-launchd-'));
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const live = new Set();
try {
  const out = path.join(tmp, 'plists');
  execFileSync(process.execPath, [path.join(root, 'render-hub-launchd.mjs'), '--out', out, '--home', tmp,
    '--node', process.execPath, '--skill', path.dirname(root)], { env: { ...process.env, HOME: tmp }, encoding: 'utf8' });
  const expectedPlistPath = [...new Set([path.dirname(process.execPath), '/opt/homebrew/bin', '/opt/homebrew/sbin',
    '/usr/local/bin', '/usr/bin', '/bin', path.join(tmp, '.local/bin')])].join(':');
  for (const account of ['ttadk', 'trae', 'main', 'b']) {
    const file = path.join(out, `dev.project-orchestrator.hub.${account}.plist`);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('<key>KeepAlive</key><true/>'));
    assert.ok(text.includes(`<string>--account</string><string>${account}</string><string>hub</string><string>--foreground</string>`));
    assert.ok(text.includes(`<key>PATH</key><string>${expectedPlistPath}</string>`));
    assert.ok(!/__[A-Z_]+__/.test(text));
    if (process.platform === 'darwin') execFileSync('plutil', ['-lint', file]);
  }
  const refused = spawnSync(process.execPath, [path.join(root, 'render-hub-launchd.mjs'), '--home', tmp,
    '--out', path.join(tmp, 'Library/LaunchAgents')], { encoding: 'utf8' });
  assert.notEqual(refused.status, 0); assert.ok(!fs.existsSync(path.join(tmp, 'Library/LaunchAgents')));
  console.log('ok   four valid KeepAlive foreground account templates, explicit runtime paths, no automatic install');

  const registry = path.join(tmp, 'registered-accounts.json'), registeredOut = path.join(tmp, 'registered-plists');
  fs.writeFileSync(registry, JSON.stringify({ trae: {}, alt: {} }));
  const render = (output, flags = []) => execFileSync(process.execPath, [path.join(root, 'render-hub-launchd.mjs'),
    '--out', output, '--home', tmp, ...flags], { env: { ...process.env, HOME: tmp, CODEX_ACCOUNTS: registry }, encoding: 'utf8' });
  render(registeredOut);
  assert.deepEqual(fs.readdirSync(registeredOut).sort(), ['alt', 'trae'].map((a) => `dev.project-orchestrator.hub.${a}.plist`));
  const altFile = path.join(registeredOut, 'dev.project-orchestrator.hub.alt.plist');
  const altText = fs.readFileSync(altFile, 'utf8');
  assert.ok(altText.includes('<string>--account</string><string>alt</string>'));
  assert.ok(altText.includes(`<key>PATH</key><string>${expectedPlistPath}</string>`));
  assert.ok(altText.includes('hub.alt</string>')); assert.ok(altText.includes('/alt.err.log'));
  assert.ok(!/hub\.main|<string>main<\/string>|\/main\./.test(altText));
  if (process.platform === 'darwin') execFileSync('plutil', ['-lint', altFile]);
  const explicitOut = path.join(tmp, 'explicit-plists');
  render(explicitOut, ['--accounts', 'b,alt,b']);
  assert.deepEqual(fs.readdirSync(explicitOut).sort(), ['alt', 'b'].map((a) => `dev.project-orchestrator.hub.${a}.plist`));
  const brewNodeOut = path.join(tmp, 'brew-node-plists');
  render(brewNodeOut, ['--accounts', 'main', '--node', '/opt/homebrew/bin/node']);
  const brewNodeText = fs.readFileSync(path.join(brewNodeOut, 'dev.project-orchestrator.hub.main.plist'), 'utf8');
  assert.ok(brewNodeText.includes(`<key>PATH</key><string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:${tmp}/.local/bin</string>`));
  fs.writeFileSync(registry, '{}');
  const emptyOut = path.join(tmp, 'empty-plists'); render(emptyOut); assert.deepEqual(fs.readdirSync(emptyOut), []);
  console.log('ok   registered alt account renders from generic template; explicit accounts override registry, duplicates collapse, empty registry stays empty');

  const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
  const marker = path.join(tmp, 'hub-ready'), starts = path.join(tmp, 'starts.jsonl'), proxyPid = path.join(tmp, 'proxy-pid');
  const kit = path.join(tmp, 'kit'), scripts = path.join(kit, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  const kitGit = (...args) => execFileSync('git', ['-C', kit, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  kitGit('init', '-q');
  const commit = () => kitGit('-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'fixture');
  commit();
  const revision = kitGit('rev-parse', 'HEAD');
  const worker = path.join(scripts, 'codex-worker.mjs');
  fs.writeFileSync(worker, `import fs from 'node:fs';
if(process.env.PROBE_HANG){setInterval(()=>{},1000);}else process.exit(fs.existsSync(process.env.HUB_MARKER)?0:1);`);
  const fakeHub = `#!/usr/bin/env node
const fs=require('fs');fs.appendFileSync(process.env.STARTS,JSON.stringify({bin:process.argv[1],args:process.argv.slice(2),pid:process.pid,codexHome:process.env.CODEX_HOME??null,path:process.env.PATH,marker:process.env.FIXTURE_MARKER,noAutoUpgrade:process.env.BYTEDCLI_NO_AUTO_UPGRADE})+'\\n');
if(process.env.HUB_FAIL)process.exit(1);
if(process.env.HUB_PORT){require('net').createServer().listen(Number(process.env.HUB_PORT),'127.0.0.1');}
fs.writeFileSync(process.env.HUB_MARKER,String(process.pid));
if(process.env.DETACHED_FIXTURE)process.exit(0);
process.on('SIGTERM',()=>{if(process.env.HUB_TERM_IGNORE)return;fs.rmSync(process.env.HUB_MARKER,{force:true});process.exit(0);});
if(process.env.HUB_DIE_MS)setTimeout(()=>{fs.rmSync(process.env.HUB_MARKER,{force:true});process.exit(1);},Number(process.env.HUB_DIE_MS));setInterval(()=>{},1000);`;
  for (const name of ['codex', 'traex']) fs.writeFileSync(path.join(bin, name), fakeHub, { mode: 0o755 });
  fs.writeFileSync(path.join(scripts, 'ttadk-search-proxy.mjs'), `import http from 'node:http';import fs from 'node:fs';
const port=Number(process.argv[process.argv.indexOf('--port')+1]);
fs.writeFileSync(process.env.PROXY_PID+'.args',JSON.stringify(process.argv.slice(2)));
const server=http.createServer((q,r)=>{r.end('ok');}).listen(port,'127.0.0.1',()=>fs.writeFileSync(process.env.PROXY_PID,String(process.pid)));
process.on('SIGTERM',()=>server.close(()=>process.exit(0)));`);
  const driver = path.join(tmp, 'driver.mjs');
  fs.writeFileSync(driver, `import {runHubForeground} from ${JSON.stringify(path.join(root, 'lib/hub-foreground.mjs'))};
const code=await runHubForeground({account:process.env.ACCOUNT,profile:JSON.parse(process.env.PROFILE||'{}'),hub:'ws://127.0.0.1:1',
script:${JSON.stringify(worker)},home:process.env.HOME,interval:30,...JSON.parse(process.env.OPTIONS||'{}')});process.exit(code);`);
  const env = { ...process.env, HOME: tmp, PATH: `${bin}:/opt/homebrew/bin:/opt/homebrew/sbin:/usr/bin:/bin:/opt/homebrew/bin`, HUB_MARKER: marker, STARTS: starts, FIXTURE_MARKER: 'keep-me',
    PROXY_PID: proxyPid, CODEX_HOME: path.join(tmp, 'account-home') };
  const reset = () => { for (const file of [marker, starts, proxyPid]) fs.rmSync(file, { force: true }); };
  const start = (account, profile = {}, overrides = {}, options = {}) => {
    const child = spawn(process.execPath, [driver], { env: { ...env, ...overrides, ACCOUNT: account, PROFILE: JSON.stringify(profile), OPTIONS: JSON.stringify(options) }, stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child); child.once('exit', () => live.delete(child));
    let errors = ''; child.stderr.on('data', (part) => { errors += part; });
    child.stdout.resume(); return { child, exited: once(child, 'exit'), error: () => errors };
  };
  const waitFile = async (file, run) => {
    // Parallel fixture load can delay an owned child's first scheduled turn.
    // Use the same bounded readiness budget as waitLog, and stop on child exit.
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(file) && run.child.exitCode === null && run.child.signalCode === null
      && Date.now() < deadline) await tick(20);
    assert.ok(fs.existsSync(file), run.error()); await tick(100);
  };
  const waitLog = async (account, error, offset, text, run) => {
    const file = path.join(hubDirectory(tmp), `${account}${error ? '.err' : ''}.log`);
    const observed = () => {
      try { return fs.readFileSync(file, 'utf8').slice(offset).includes(text); } catch { return false; }
    };
    const deadline = Date.now() + 10000;
    while (!observed() && run.child.exitCode === null && run.child.signalCode === null && Date.now() < deadline) await tick(20);
    assert.ok(observed(), `supervisor did not report ${text}: ${run.error()}`);
  };
  const checkAppServerPath = ({ path: observed, marker: preserved }) => {
    const paths = [path.dirname(process.execPath), path.join(root, 'hooks/shims'), bin, '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/bin', '/bin'];
    assert.equal(observed, [...new Set(paths)].join(':'));
    assert.equal(preserved, 'keep-me');
  };
  const recordedStart = () => JSON.parse(fs.readFileSync(starts, 'utf8').trim());
  const preload = path.join(tmp, 'detached.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';
    globalThis.WebSocket = class { constructor(){setImmediate(()=>this.onerror?.());} close(){} };
    globalThis.fetch = async () => ({ ok: fs.existsSync(process.env.HUB_MARKER) });`);
  fs.mkdirSync(env.CODEX_HOME);
  const accounts = path.join(tmp, 'detached-accounts.json');
  fs.writeFileSync(accounts, JSON.stringify({ main: { home: env.CODEX_HOME, hub: 'ws://127.0.0.1:1' } }));
  const detached = spawnSync(process.execPath, [path.join(root, 'codex-worker.mjs'), '--account', 'main', 'hub'], {
    env: { ...env, RULES_SHARED: tmp, CODEX_ACCOUNTS: accounts, DETACHED_FIXTURE: '1', NODE_OPTIONS: `--import=${preload}` },
    encoding: 'utf8', timeout: 15000 });
  assert.equal(detached.status, 0, detached.stderr + detached.stdout);
  checkAppServerPath(recordedStart());
  console.log('ok   detached hub launch seeds Homebrew PATH in the app-server child');

  reset();
  let run = start('main');
  await waitLog('main', false, 0, 'launchd hub supervisor: main', run);
  assert.equal(JSON.parse(fs.readFileSync(starts, 'utf8').trim()).noAutoUpgrade, '1');
  checkAppServerPath(recordedStart());
  const hubPid = Number(fs.readFileSync(marker, 'utf8'));
  const runtime = readHubRuntime(tmp, 'main');
  assert.equal(runtime.pid, run.child.pid); assert.equal(runtime.childPid, hubPid);
  assert.equal(runtime.entry, worker); assert.equal(runtime.hub, 'ws://127.0.0.1:1');
  assert.equal(runtime.revision, revision);
  commit();
  assert.notEqual(kitGit('rev-parse', 'HEAD'), revision);
  assert.equal(readHubRuntime(tmp, 'main').revision, revision);
  run.child.kill('SIGTERM'); assert.equal((await run.exited)[0], 0);
  assert.ok(!fs.existsSync(marker)); assert.throws(() => process.kill(hubPid, 0));
  console.log('ok   unreachable hub starts as an owned foreground child and stops with its supervisor');

  reset(); fs.writeFileSync(marker, 'external');
  run = start('b'); await waitLog('b', false, 0, 'standby; reachable hub retained', run);
  assert.equal(run.child.exitCode, null); assert.ok(!fs.existsSync(starts));
  assert.equal(readHubRuntime(tmp, 'b').childPid, null);
  run.child.kill('SIGTERM'); assert.equal((await run.exited)[0], 0);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'external');
  console.log('ok   successful empty-list probe retains reachable hub without restart/duplicate/kill');

  reset(); run = start('trae', { kind: 'trae', bin: path.join(bin, 'traex') }, { BYTEDCLI_NO_AUTO_UPGRADE: '0' }); await waitFile(marker, run);
  assert.equal(JSON.parse(fs.readFileSync(starts, 'utf8').trim()).noAutoUpgrade, '1');
  const details = JSON.parse(fs.readFileSync(starts, 'utf8').trim());
  checkAppServerPath(details);
  assert.equal(details.codexHome, null); assert.ok(details.bin.endsWith('/traex'));
  process.kill(Number(fs.readFileSync(marker)), 'SIGKILL'); assert.equal((await run.exited)[0], 1);
  console.log('ok   TRAE uses its own binary/home; hub death exits nonzero for launchd KeepAlive');

  reset();
  const server = net.createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise((r) => server.close(r));
  run = start('ttadk', { kind: 'ttadk', searchPort: port, home: env.CODEX_HOME }); await waitFile(proxyPid, run); await waitFile(marker, run);
  checkAppServerPath(recordedStart());
  const proxyArgs = JSON.parse(fs.readFileSync(proxyPid + '.args', 'utf8'));
  assert.equal(proxyArgs[proxyArgs.indexOf('--log') + 1], path.join(env.CODEX_HOME, 'search-proxy.log'));
  const ownedHub = Number(fs.readFileSync(marker)), ownedProxy = Number(fs.readFileSync(proxyPid));
  process.kill(ownedProxy, 'SIGKILL'); assert.equal((await run.exited)[0], 1);
  assert.throws(() => process.kill(ownedHub, 0));
  console.log('ok   TTADK proxy is managed with the hub; proxy death tears down owned hub for a clean KeepAlive restart');

  reset();
  run = start('main', {}, { HUB_TERM_IGNORE: '1' }); await waitFile(marker, run);
  const survivor = Number(fs.readFileSync(marker));
  run.child.kill('SIGTERM'); assert.equal((await run.exited)[0], 0);
  assert.throws(() => process.kill(survivor, 0));
  console.log('ok   owned TERM survivor receives SIGKILL escalation');

  fs.rmSync(path.join(hubDirectory(tmp), 'main.state.json'), { force: true }); reset();
  for (let attempt = 1; attempt <= 5; attempt++) {
    run = start('main', {}, { HUB_FAIL: '1' }, { baseBackoffMs: 15 });
    assert.equal((await run.exited)[0], 1);
    const state = readHubState(tmp, 'main');
    assert.equal(state.failures, attempt); assert.equal(state.mode, attempt === 5 ? 'BLOCKED' : 'BACKOFF');
    if (attempt < 5) {
      const backoff = Math.min(900000, 15 * 2 ** (attempt - 1)), delta = state.retryAt - state.t;
      assert.ok(delta >= backoff && delta <= backoff + 5, `backoff ${delta} not within [${backoff}, ${backoff + 5}] ms`);
      await tick(Math.max(0, state.retryAt - Date.now()) + 20);
    }
  }
  const blockedStarts = fs.readFileSync(starts, 'utf8');
  const blockedLogOffset = fs.readFileSync(path.join(hubDirectory(tmp), 'main.err.log'), 'utf8').length;
  run = start('main', {}, { HUB_FAIL: '1' }); await waitLog('main', true, blockedLogOffset, 'hub BLOCKED: main;', run);
  assert.equal(run.child.exitCode, null); assert.equal(fs.readFileSync(starts, 'utf8'), blockedStarts);
  run.child.kill('SIGTERM'); assert.equal((await run.exited)[0], 0);
  console.log('ok   permanent failures persist exponential backoff then BLOCKED standby without a silent start loop');

  fs.rmSync(path.join(hubDirectory(tmp), 'main.state.json'), { force: true }); reset();
  for (let attempt = 1; attempt <= 2; attempt++) {
    run = start('main', {}, { HUB_DIE_MS: '250' }, { baseBackoffMs: 15 });
    assert.equal((await run.exited)[0], 1);
    const state = readHubState(tmp, 'main'); assert.equal(state.failures, attempt);
    await tick(Math.max(0, state.retryAt - Date.now()) + 20);
  }
  console.log('ok   short-lived ready hubs do not reset the consecutive-failure counter');

  reset();
  const bound = net.createServer(); bound.listen(0, '127.0.0.1'); await once(bound, 'listening');
  try {
    run = start('b', {}, { PROBE_HANG: '1', HUB_PORT: String(bound.address().port) }, { probeTimeoutMs: 150 });
    assert.equal((await run.exited)[0], 1);
    assert.equal(bound.listening, true); assert.equal(readHubState(tmp, 'b').mode, 'BACKOFF');
    const failedPid = JSON.parse(fs.readFileSync(starts, 'utf8').trim()).pid;
    assert.throws(() => process.kill(failedPid, 0));
  } finally { await new Promise((r) => bound.close(r)); }
  console.log('ok   hung-but-bound list probe races with bind failure without killing the unmanaged listener');

  writeHubLog(tmp, 'b', '12345678', true, 10); writeHubLog(tmp, 'b', 'abcdefgh', true, 10);
  const errLog = path.join(hubDirectory(tmp), 'b.err.log');
  assert.equal(fs.readFileSync(errLog, 'utf8'), 'abcdefgh');
  assert.equal(fs.statSync(errLog + '.1').size <= 10, true);
  writeHubLog(tmp, 'b', 'x'.repeat(20), true, 10);
  assert.equal(fs.statSync(errLog).size, 10); assert.equal(fs.statSync(errLog + '.1').size <= 10, true);
  fs.truncateSync(errLog, HUB_LOG_LIMIT + 1);
  const diagnostics = readHubDiagnostics(tmp);
  assert.equal(diagnostics.entries.find((e) => e.account === 'b').logs.find((l) => l.name === 'b.err.log').oversized, true);
  const report = formatReview(review([{ schema: 1, host: 'fixture', t: Date.now(), complete: true, hubSupervisors: diagnostics }]));
  assert.match(report, /Hub supervisor main:.*BACKOFF/); assert.match(report, /Hub log oversized: b.err.log/);
  assert.match(report, /tell global-rules owner/);
  writeHubLog(tmp, 'b', 'next error', true);
  assert.ok(fs.statSync(errLog).size <= HUB_LOG_LIMIT); assert.ok(fs.statSync(errLog + '.1').size <= HUB_LOG_LIMIT);
  writeHubLog(tmp, 'b', 'stdout', false, 10); writeHubLog(tmp, 'b', 'next stdout', false, 10);
  assert.ok(fs.statSync(path.join(hubDirectory(tmp), 'b.log')).size <= 10);
  assert.throws(() => writeHubLog(tmp, 'b', 'invalid', false, 0), /invalid hub log limit/);
  console.log('ok   stdout/stderr rotation stays bounded and nightly review surfaces backoff and oversized log metadata');
  console.log('\nall pass');
} finally {
  for (const child of live) child.kill('SIGTERM');
  if (live.size) await tick(300);
  for (const child of live) child.kill('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
}
