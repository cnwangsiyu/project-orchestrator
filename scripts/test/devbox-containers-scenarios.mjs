#!/usr/bin/env node
// Containers of a run are proven, removed and counted before its slot is clean.
// The real remote scripts run against a scripted docker and a private socket.
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { remoteScripts } from '../devbox-run.mjs';
import { cleanupEvidence, containerPython } from '../lib/devbox-containers.mjs';

// A short path: macOS limits a socket path to 104 bytes.
const temp = fs.realpathSync(fs.mkdtempSync('/tmp/dbc-'));
const bin = path.join(temp, 'bin'), proc = path.join(temp, 'proc'), socket = path.join(temp, 'd.sock');
const state = path.join(temp, 'state.json'), calls = path.join(temp, 'calls');
for (const dir of [bin, proc]) fs.mkdirSync(dir);
// The format is checked by field name; its rendering is what docker prints.
fs.writeFileSync(path.join(bin, 'docker'), `#!${process.execPath}
const fs=require('node:fs'), file=${JSON.stringify(state)};
const a=process.argv.slice(2); if(a[0]!=='-H'||a[1]!=='unix://'+${JSON.stringify(socket)})process.exit(9);
const [op,...rest]=a.slice(2), s=JSON.parse(fs.readFileSync(file)), save=()=>fs.writeFileSync(file,JSON.stringify(s));
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify([op,...rest])+'\\n');
if(s.hang===true||s.hang===op){setTimeout(()=>{},60000);return;}
if(s.refuse)process.exit(1);
if(op==='ps')console.log(s.rows.map(r=>r.id).join('\\n'));
else if(op==='inspect'){
  const format=rest[rest.indexOf('--format')+1], ids=rest.slice(rest.indexOf('--format')+2);
  if(/Env|Cmd|Args/.test(format))process.exit(9);
  if(s.vanish){s.rows=s.rows.filter(r=>r.id!==s.vanish);delete s.vanish;save();}
  let code=0;
  for(const id of ids){const r=s.rows.find(r=>r.id===id);if(!r){code=1;continue;}
    console.log(JSON.stringify({id:r.id,name:'/'+r.name,created:r.created,state:r.state,labels:r.labels??null,mounts:r.mounts||[]}));}
  process.exitCode=code;
}
else if(op==='stop'){for(const r of s.rows)if(rest.includes(r.id)&&!s.ignoreStop)r.state='exited';save();}
else if(op==='rm'){if(rest[0]!=='-f')process.exit(9);if(s.stuck)process.exit(1);s.rows=s.rows.filter(r=>!rest.includes(r.id));save();}
else process.exit(9);
`, { mode: 0o755 });
const server = net.createServer(); await new Promise(resolve => server.listen(socket, resolve));

// Point the scripts at the fixture daemon and, on macOS, at an empty /proc.
const adapt = source => source.replaceAll("'/var/run/docker.sock'", "'/nonexistent/docker.sock'").replaceAll("'/run/user/'", "'/nonexistent/'")
  .replaceAll("pathlib.Path('/proc')", `pathlib.Path(${JSON.stringify(proc)})`).replaceAll("'/proc/'", JSON.stringify(proc + '/'));
// `quick` shortens the removal limits (15 s and 7 s); one case keeps the real ones.
const quicken = source => source.replace('time.monotonic()+15)', 'time.monotonic()+5)').replace('time.monotonic()+7)', 'time.monotonic()+1)');
function python(source, data, { docker = true, quick = false } = {}) {
  if (quick) source = quicken(source);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DOCKER_HOST: docker ? 'unix://' + socket : 'unix:///nonexistent/other.sock' };
  return new Promise(resolve => {
    const begun = Date.now(), child = spawn('python3', ['-c', adapt(source), Buffer.from(JSON.stringify(data)).toString('base64')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', text => { stdout += text; }); child.stderr.on('data', text => { stderr += text; });
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 45_000);
    child.once('close', code => { clearTimeout(watchdog); resolve({ code, stdout, stderr, ms: Date.now() - begun }); });
  });
}
const now = Date.now() / 1000, at = offset => new Date((now + offset) * 1000).toISOString().replace(/\.(\d+)Z/, '.$1456789Z');
let next = 0;
const box = (name, fields = {}) => ({ id: (++next).toString(16).padStart(64, 'c'), name, state: 'running', created: at(-50), ...fields });
const docker = (rows, extra = {}) => { fs.writeFileSync(state, JSON.stringify({ rows, ...extra })); fs.rmSync(calls, { force: true }); };
const left = () => JSON.parse(fs.readFileSync(state)).rows.map(row => row.name);
const log = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

// A finished job: launched 100 s ago, ended 10 s ago unless `done` is false.
function job({ slot = 'devbox-cn-1', done = true, workspace, launched = true } = {}) {
  const root = path.join(temp, 'devbox-run'), run = randomUUID(), control = path.join(root, 'runs', run);
  workspace ??= path.join(root, 'wt/fixture/id-1234/', slot);
  fs.mkdirSync(control, { recursive: true }); fs.mkdirSync(workspace, { recursive: true });
  const record = (name, value, offset) => { const file = path.join(control, name); fs.writeFileSync(file, JSON.stringify({ run, ...value })); fs.utimesSync(file, now + offset, now + offset); };
  if (launched) { record('owner.json', { pid: 2147483000, start: '1' }, -101); record('group.json', { pid: 2147483001, start: '1', workspace, slot }, -100); }
  if (launched && done) record('done.json', { gone: true, exit: 0 }, -10);
  return { root, run, control, workspace, slot, label: { 'devbox-run.control': run } };
}
const cleanup = async (f, options) => { const r = await python(remoteScripts.cleanup, { root: f.root, control: f.control }, options); return { ...r, evidence: cleanupEvidence(r.stderr, f.run) }; };
const pending = async (f, options) => { const r = await python(remoteScripts['cleanup-pending'], { root: f.root, control: f.control }, options); assert.equal(r.code, 0, r.stderr); return JSON.parse(r.stdout); };
const reconnect = async f => (await python(remoteScripts.reconnect, { control: f.control })).stdout.trim();

try {
  let f = job(), other = job({ slot: 'devbox-cn-2' });
  const mount = file => ({ mounts: [path.join(f.workspace, file)] });
  docker([
    box('labelled', { labels: f.label }), box('labelled-created', { labels: f.label, state: 'created' }),
    box('mounted', mount('data')), box('mounted-root', mount('.')), box('control', { mounts: [f.control] }),
    // Not proven, whatever the name looks like.
    box(`w-${f.run}`), box('parent-mount', { mounts: [f.root, '/'] }), box('sibling', { mounts: [f.workspace + '0/data'] }),
    box('older', { ...mount('data'), created: at(-5000) }), box('later-holder', { ...mount('data'), created: at(-1) }),
    box('foreign', { ...mount('data'), labels: other.label }), box('other-slot', { mounts: [other.workspace], created: at(-5000) }),
  ]);
  const before = await pending(f);
  assert.deepEqual([before.clean, before.count, before.containers], [false, 0, 5], 'the read-only check counts proven containers');
  assert.equal(await reconnect(f), 'containers-left');
  assert.ok(log().every(([op]) => ['ps', 'inspect'].includes(op)), 'checks never change a container');
  let r = await cleanup(f);
  assert.equal(r.code, 0, r.stderr); assert.equal(r.stdout.trim(), 'group-gone');
  const kept = [`w-${f.run}`, 'parent-mount', 'sibling', 'older', 'later-holder', 'foreign', 'other-slot'];
  assert.deepEqual(left(), kept);
  assert.equal(r.evidence.containers, 0);
  assert.deepEqual(r.evidence.removedContainers.map(row => [row.name, row.proof]), [['labelled', 'label'], ['labelled-created', 'label'],
    ['mounted', 'workspace-mount'], ['mounted-root', 'workspace-mount'], ['control', 'run-directory-mount']]);
  assert.deepEqual(r.evidence.unownedContainers.map(row => row.name), [`w-${f.run}`, 'parent-mount', 'sibling', 'older', 'later-holder']);
  const stopped = log().find(([op]) => op === 'stop');
  assert.deepEqual(stopped.slice(0, 3), ['stop', '-t', '4']); assert.equal(stopped.length, 7, 'only running containers are stopped');
  assert.ok(log().findIndex(([op]) => op === 'stop') < log().findIndex(([op]) => op === 'rm'));
  assert.equal((await pending(f)).clean, true); assert.equal(await reconnect(f), 'group-gone');
  r = await cleanup(f); assert.equal(r.code, 0); assert.deepEqual(left(), kept, 'cleanup is safe to repeat');
  console.log('PASS label, workspace and run-directory proof; stop then remove; unproven containers are listed and kept');

  // The supervisor died without done.json. After the first cleanup the slot can have a new holder.
  f = job({ done: false }); docker([box('mine', { ...mount('x') }), box('image')]);
  assert.equal((await cleanup(f)).code, 0); assert.deepEqual(left(), ['image']);
  const stamp = path.join(f.control, 'containers-clear'); assert.ok(fs.existsSync(stamp)); fs.utimesSync(stamp, now - 60, now - 60);
  docker([box('new-holder', mount('x'))]);
  assert.equal((await cleanup(f)).code, 0); assert.deepEqual(left(), ['new-holder'], 'a late stop never touches a later holder');
  const gc = job({ workspace: path.join(temp, 'devbox-run') }); docker([box('elsewhere', { mounts: [path.join(gc.root, 'wt/a')] })]);
  assert.equal((await cleanup(gc)).code, 0); assert.deepEqual(left(), ['elsewhere'], 'the runner root is not a slot workspace');
  console.log('PASS later slot holders and runner-root jobs do not turn a mount into proof');

  f = job(); docker([box('mine', { labels: f.label })], { hang: true });
  r = await cleanup(f);
  assert.equal(r.code, 70); assert.ok(!r.stdout.includes('group-gone')); assert.ok(r.ms < 25_000, `${r.ms} ms`);
  assert.match(r.evidence.containerError, /did not answer in time/); assert.equal(r.evidence.count, 0);
  let check = await pending(f); assert.deepEqual([check.clean, check.containers], [false, null]); assert.match(check.containerError, /did not answer/);
  assert.equal(await reconnect(f), 'containers-left');
  docker([box('mine', { labels: f.label })], { hang: 'stop' });
  assert.notEqual(quicken(remoteScripts.cleanup), remoteScripts.cleanup);
  assert.equal((await cleanup(f, { quick: true })).code, 0, 'a stop that hangs is followed by a forced removal'); assert.deepEqual(left(), []);
  docker([box('mine', { labels: f.label })], { stuck: true });
  r = await cleanup(f, { quick: true }); assert.equal(r.code, 70); assert.equal(r.evidence.containers, 1);
  docker([box('mine', { labels: f.label })], { refuse: true });
  r = await cleanup(f); assert.equal(r.code, 70); assert.match(r.evidence.containerError, /refused/);
  const gone = box('short-lived'); docker([gone, box('mine', { labels: f.label })], { vanish: gone.id });
  assert.equal((await cleanup(f)).code, 0, 'another container that ends during the check is not an error');
  console.log('PASS an unanswered, refused or incomplete removal stays unconfirmed within the time limit');

  docker([box('mine', { labels: f.label })], { hang: true });
  r = await cleanup(f, { docker: false }); assert.equal(r.code, 0); assert.deepEqual(log(), [], 'no socket, no docker command');
  const never = job({ launched: false }); r = await cleanup(never); assert.equal(r.code, 0, r.stderr); assert.deepEqual(log(), []);
  console.log('PASS a host without Docker, or a job that never launched, runs no docker command');

  f = job(); docker([box('legacy', mount('data')), box('exited', { ...mount('data'), state: 'exited' })]);
  const dead = async () => python(remoteScripts['dead-slot'], { root: f.root, slot: f.slot });
  r = await dead(); assert.equal(r.code, 0, r.stderr); assert.deepEqual([JSON.parse(r.stdout).clean, JSON.parse(r.stdout).containers], [false, 1]);
  docker([box('elsewhere', { mounts: [other.workspace] })]); assert.equal(JSON.parse((await dead()).stdout).clean, true);
  docker([], { hang: true }); assert.equal((await dead()).code, 70);
  console.log('PASS the dead-holder check keeps a slot whose workspace is mounted by a live container');

  docker([box('lynx-export-a', { state: 'created', created: at(-90000) }), box('old-exited', { state: 'exited', created: at(-90000), labels: other.label }),
    box('recent', { state: 'created', created: at(-80000) }), box('running', { created: at(-90000) })]);
  const audit = "import os,json,pathlib,time\n" + containerPython + "\nprint(json.dumps(stale_containers(time.monotonic()+5)))";
  const stale = JSON.parse((await python(audit, {})).stdout);
  assert.deepEqual(stale.map(row => [row.name, row.state, row.run]), [['lynx-export-a', 'created', null], ['old-exited', 'exited', other.run]]);
  assert.equal(left().length, 4); assert.match(remoteScripts.maintenance, /stale_containers\(/);
  assert.match(remoteScripts.run, /'DEVBOX_RUN_CONTAINER_LABEL':'devbox-run\.control='\+ctl\.name/);
  console.log('PASS the maintenance audit reports old stopped containers and removes none');
} finally { server.close(); fs.rmSync(temp, { recursive: true, force: true }); }
