import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'archive-yield-')));
const tree = path.join(root, 'release');
const host = '10.199.23.51';
const threshold = 20 * 2 ** 30;
const first = '11111111-1111-1111-1111-111111111111';
const next = '22222222-2222-2222-2222-222222222222';
fs.mkdirSync(path.join(tree, 'res'), { recursive: true });
for (const script of ['devbox-archive-sweep.sh', 'devbox-archive-sweep.py']) {
  fs.copyFileSync(path.join(source, script), path.join(tree, script));
}
fs.symlinkSync(path.join(source, 'lib'), path.join(tree, 'lib'), 'dir');
const installed = path.join(root, '.agents/skills/project-orchestrator');
fs.mkdirSync(path.dirname(installed), { recursive: true });
fs.mkdirSync(installed);
fs.symlinkSync(tree, path.join(installed, 'scripts'), 'dir');
const live = path.join(installed, 'scripts/devbox-archive-sweep.sh');

fs.writeFileSync(path.join(tree, 'res/res'), `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
shared = Path(os.environ['RULES_SHARED'])
args = sys.argv[1:]
def slot_for(box):
    return 'devbox-cn-fixture-' + box.rsplit('.', 1)[-1]
def hold_for(slot):
    return shared/'locks'/f'{slot}.d'
def emit(value):
    with (shared/'events').open('a') as log:
        print(value, file=log)
if args[0] == 'wait-pool':
    box = args[args.index('--for')+1].split()[-1]
    slot = slot_for(box)
    hold = hold_for(slot)
    hold.mkdir(parents=True)
    (hold/'info').write_text('by\\t'+args[args.index('--by')+1]+'\\npid\\t'+args[args.index('--pid')+1]+'\\n')
    (hold/'box').write_text(box)
    emit('claim '+box)
    print('slot='+slot)
elif args[0] == 'slot-host':
    slot = args[1]
    hold = hold_for(slot)
    print(json.dumps(dict(slot=slot, kind='remote', host=(hold/'box').read_text(), target='fixture@fixture', root='/fixture')))
elif args[0] == 'return':
    slot = args[1]
    hold = hold_for(slot)
    emit('return '+(hold/'box').read_text())
    (hold/'box').unlink(); (hold/'info').unlink(); hold.rmdir()
else:
    sys.exit(2)
`, { mode: 0o700 });
fs.writeFileSync(path.join(tree, 'devbox-bulk-archive.py'), `
import os, runpy, sys, time
from pathlib import Path
main = runpy.run_path(${JSON.stringify(path.join(source, 'devbox-bulk-archive.py'))})
globals_ = main['main'].__globals__
globals_['HERE'] = Path(__file__).resolve().parent
real_command = main['command']
shared = Path(os.environ['RULES_SHARED'])
archive = main['GroupedArchive']
def emit(value):
    with (shared/'events').open('a') as log:
        print(value, file=log)
def command(args, **kwargs):
    if kwargs.get('cleanup'):
        emit('cleanup')
    else:
        return real_command(args, **kwargs)
globals_['command'] = command
def plan(self, after):
    if after and after[1] == '${next}':
        return dict(free=0, coldBytes=0, runs=[])
    return dict(free=0, coldBytes=${threshold + 1}, runs=[(2, '${next}', 5)])
archive.initialize_repo = lambda self: None
archive.plan = plan
archive.describe_page = lambda self, ids: [dict(run=ids[0][0], files=[dict(name='output.log', size=5, sha256='a'*64)])]
archive.replay_code = lambda *args: []
archive.pointer = lambda *args: None
archive.publish = lambda *args: emit('publish') or 'fixture-commit'
archive.verify_grouped = lambda *args: emit('verify') or {}
def stage(self, parts):
    slot = sys.argv[sys.argv.index('--slot')+1]
    command([sys.executable, '-c', """
import os, time
from pathlib import Path
import sys
shared = Path(os.environ['RULES_SHARED'])
box = (shared/'locks'/(sys.argv[1]+'.d')/'box').read_text()
(shared/f'stage-{box}.pid').write_text(str(os.getpid()))
with (shared/'events').open('a') as log:
    print('stage', file=log)
while not (shared/'stage.release').exists():
    time.sleep(0.02)
""", slot], timeout=50)
    return ('fixture.tar.zst', {}, [], [])
archive.stage_group = stage
def retire(self, ids, process):
    emit('retire')
    while not (shared/'retire.release').exists():
        main['control'].checkpoint()
        time.sleep(0.02)
    emit('retired')
    return [(5, 1)]
archive.retire_lane = retire
main['cli']()
`);

function fixture(name, box = host) {
  const shared = path.join(root, name);
  const scratch = path.join(shared, 'tmp');
  const dir = path.join(shared, 'pool-waiters/devbox-cn/waiter.fixture');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(scratch);
  fs.mkdirSync(path.join(shared, 'archive'));
  fs.writeFileSync(path.join(shared, 'archive/sweep.enabled'), '');
  const cursor = path.join(shared, `archive/.cursor-${box}-largest.json`);
  fs.writeFileSync(cursor, JSON.stringify([1, first]));
  const status = path.join(shared, `archive/sweep-status/${box}.json`);
  fs.mkdirSync(path.dirname(status));
  fs.writeFileSync(status, JSON.stringify({ consecutiveFailures: 1, coldBytes: threshold + 1 }));
  fs.writeFileSync(path.join(shared, 'events'), '');
  const events = () => fs.readFileSync(path.join(shared, 'events'), 'utf8').trim().split('\n').filter(Boolean);
  const waiter = (target = box, extra = {}) => fs.writeFileSync(path.join(dir, 'info'), Object.entries({
    holder: 'browser', claim_profile: 'browser-cold', blocked: 'browser-cold-busy',
    cold_drain_host: target, heartbeat: Math.floor(Date.now() / 1000), pid: process.pid, host: os.hostname(), ...extra,
  }).map(([key, value]) => `${key}\t${value}\n`).join(''));
  const release = phase => fs.writeFileSync(path.join(shared, `${phase}.release`), '');
  return { shared, scratch, box, cursor, status, events, waiter, release };
}

let active;
function start(fixture, args = ['--live-host', '199']) {
  const child = spawn('/bin/bash', [live, ...args], {
    env: { ...process.env, RULES_SHARED: fixture.shared, TMPDIR: fixture.scratch },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', data => { stderr += data; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
  active = { fixture, child, done, stderr: () => stderr };
  return child;
}

async function event(fixture, label) {
  const deadline = Date.now() + 20000;
  while (!fixture.events().includes(label)) {
    assert.ok(Date.now() < deadline && active.child.exitCode === null, `missing ${label}: ${fixture.events()}\n${active.stderr()}`);
    await delay(25);
  }
}

async function finish(fixture, code = 0) {
  const result = await active.done;
  assert.equal(result.code, code, JSON.stringify(result));
  assert.deepEqual(fs.readdirSync(fixture.scratch), []);
  if (fs.existsSync(path.join(fixture.shared, 'locks'))) {
    assert.deepEqual(fs.readdirSync(path.join(fixture.shared, 'locks')), []);
  }
  active = null;
  return result;
}

function checkYield(fixture) {
  const status = JSON.parse(fs.readFileSync(fixture.status));
  assert.equal(status.status, 'yielded');
  assert.equal(status.consecutiveFailures, 1);
  assert.equal(status.repeatedFailure, false);
  assert.equal(status.pressure, true);
}

try {
  const before = fixture('before');
  before.waiter();
  start(before);
  const result = await finish(before);
  assert.match(result.stderr, /COLD ARCHIVE ALERT/);
  assert.deepEqual(before.events(), []);
  checkYield(before);

  const staging = fixture('staging');
  start(staging);
  await event(staging, 'stage');
  staging.waiter('10.37.251.219', { cold_yield_hosts: `10.37.251.219,${host}` });
  await finish(staging);
  assert.deepEqual(staging.events(), [`claim ${host}`, 'stage', 'cleanup', `return ${host}`]);
  assert.deepEqual(JSON.parse(fs.readFileSync(staging.cursor)), [1, first]);
  checkYield(staging);

  const retiring = fixture('retiring');
  retiring.release('stage');
  start(retiring);
  await event(retiring, 'retire');
  retiring.waiter();
  await delay(300);
  assert.ok(!retiring.events().includes(`return ${host}`));
  retiring.release('retire');
  await finish(retiring);
  assert.deepEqual(retiring.events(), [`claim ${host}`, 'stage', 'publish', 'verify', 'retire', 'retired', 'cleanup', `return ${host}`]);
  assert.deepEqual(JSON.parse(fs.readFileSync(retiring.cursor)), [2, next]);
  checkYield(retiring);

  const ineligible = fixture('ineligible');
  ineligible.waiter('10.37.251.219', { cold_yield_hosts: '10.37.251.219', exclude_hosts: host });
  ineligible.release('stage');
  ineligible.release('retire');
  start(ineligible);
  await finish(ineligible);
  assert.ok(ineligible.events().includes('retired'));
  assert.equal(JSON.parse(fs.readFileSync(ineligible.status)).status, 'ok');

  const stopped = fixture('stopped', '10.37.251.219');
  const child = start(stopped, []);
  await event(stopped, 'stage');
  const stageDeadline = Date.now() + 20000;
  while (stopped.events().filter(label => label === 'stage').length < 3) {
    assert.ok(Date.now() < stageDeadline && child.exitCode === null, `missing parallel stages: ${stopped.events()}`);
    await delay(25);
  }
  child.kill('SIGTERM');
  await finish(stopped, 130);
  const stoppedHosts = ['10.37.251.219', '10.199.23.51', '10.37.121.175'];
  const events = stopped.events();
  assert.deepEqual(events.filter(label => label.startsWith('claim ')).sort(), stoppedHosts.map(h => `claim ${h}`).sort());
  assert.equal(events.filter(label => label === 'stage').length, 3);
  assert.equal(events.filter(label => label === 'cleanup').length, 3);
  assert.deepEqual(events.filter(label => label.startsWith('return ')).sort(), stoppedHosts.map(h => `return ${h}`).sort());
  assert.ok(Math.max(...events.map((label, index) => label.startsWith('claim ') ? index : -1))
    < Math.min(...events.map((label, index) => label.startsWith('return ') ? index : Infinity)),
  `hosts did not hold leases concurrently: ${events}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(stopped.cursor)), [1, first]);
  for (const host of stoppedHosts) {
    const pid = Number(fs.readFileSync(path.join(stopped.shared, `stage-${host}.pid`), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }

  const script = path.join(tree, 'stage-devbox-archive-launchd.py');
  fs.copyFileSync(path.join(source, 'stage-devbox-archive-launchd.py'), script);
  const plist = path.join(root, 'staged.plist');
  const staged = spawnSync('python3', [script, '--out', plist, '--shared', root, '--bin', path.dirname(process.execPath)], {
    env: { ...process.env, HOME: root }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(staged.status, 0, staged.stderr);
  const parsed = spawnSync('python3', ['-c', 'import json,plistlib,sys; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))["ProgramArguments"]))', plist],
    { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual(JSON.parse(parsed.stdout), ['/bin/bash', live]);
  console.log('archive yield, transaction completion, TERM cleanup and live LaunchAgent path passed');
} finally {
  if (active) {
    active.fixture.release('stage');
    active.fixture.release('retire');
    active.child.kill('SIGTERM');
    await active.done;
  }
  fs.rmSync(root, { recursive: true, force: true });
}
