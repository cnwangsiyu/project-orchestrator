import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devbox-opaque-archive-')));
const tools = fileURLToPath(new URL('../', import.meta.url));
const run = '99999999-1111-2222-3333-444444444444';
const pending = '99999999-1111-2222-3333-555555555555';
const name = 'slot-edits/cdb4ee2aea69cc6a-12345678901234567890123456789012.patch';
const ctl = path.join(dir, 'runs', run);
const old = new Date(Date.now() - 72 * 3600000);
const remote = (op, data = {}) => spawnSync('python3', [path.join(tools, 'lib/devbox-archive-remote.py'), op], {
  input: JSON.stringify({ root: dir, run, cutoff: Date.now()/1000 - 86400, blocked: [], maxRuns: 8, ...data }), maxBuffer: 2 ** 20
});
const request = (op, data) => {
  const result = remote(op, data);
  assert.equal(result.status, 0, result.stderr.toString());
  return JSON.parse(result.stdout.toString());
};
const receipt = { run, pid: 2147483647, start: '12', gone: true };
const write = (base, file, value) => {
  const p = path.join(base, file);
  fs.writeFileSync(p, value, { mode: 0o600 }); fs.utimesSync(p, old, old);
};
const patch = 'diff --git a/assets/fixture.bin b/assets/fixture.bin\nGIT binary patch\nliteral 3\nKcmZQzU{&%A\n';
try {
  fs.mkdirSync(path.join(ctl, 'slot-edits'), { recursive: true });
  for (const n of ['done.json', 'group.json', 'owner.json']) write(ctl, n, JSON.stringify(receipt));
  write(ctl, name, patch);
  const point = request('list', { payloadFirst: true }).runs;
  assert.deepEqual(point.map(row => row[1]), [run]);
  const later = request('list', { payloadFirst: true, after: point[0].slice(0, 2) });
  assert.deepEqual(later.runs, []);
  assert.equal(later.coldBytes, point[0][2], 'cursor does not hide cold bytes from the metric');
  assert.deepEqual(request('list', { blocked: [run] }).runs, []);
  const pendingRoot = path.join(dir, 'runs', pending);
  fs.mkdirSync(pendingRoot);
  write(pendingRoot, 'inputs.json', JSON.stringify({ input: path.join(ctl, 'output.log') }));
  assert.deepEqual(request('list', { payloadFirst: true }).runs, []);
  fs.unlinkSync(path.join(pendingRoot, 'inputs.json'));
  const planned = request('describe').files.find(f => f.name === name);
  assert.equal(planned.size, Buffer.byteLength(patch));
  const packed = remote('bundle', { files: [planned], blob: true });
  assert.equal(packed.status, 0, packed.stderr.toString());
  assert.ok(packed.stdout.includes('payload.patch'));
  write(ctl, name, patch + 'changed after plan\n');
  assert.deepEqual(request('retire', { files: [planned], ref: 'refs/heads/runs', object: 'fixture', commit: 'fixture' }), []);
  assert.ok(fs.existsSync(path.join(ctl, name)));
  const updated = request('describe').files.find(f => f.name === name);
  const proof = { files: [updated], ref: 'refs/heads/runs', object: 'fixture', commit: 'fixture' };
  write(pendingRoot, 'inputs.json', JSON.stringify({ input: path.join(ctl, name) }));
  assert.deepEqual(request('retire', proof), [], 'a reference created after planning blocks retirement');
  fs.unlinkSync(path.join(pendingRoot, 'inputs.json'));
  const retired = request('retire', proof);
  assert.equal(retired[0].name, name);
  assert.ok(!fs.existsSync(path.join(ctl, name)) && fs.existsSync(path.join(ctl, 'bulk-archive.json')));
  assert.ok(fs.existsSync(path.join(ctl, 'done.json')));
  const escapedOpaque = 'diff --git "a/assets/\\303\\251.bin" "b/assets/\\303\\251.bin"\nGIT binary patch\n';
  write(ctl, name, escapedOpaque);
  assert.equal(request('describe').files.find(f => f.name === name).size, Buffer.byteLength(escapedOpaque));
  for (const pathname of ['a/.netrc b/.netrc', '"a/\\056netrc" "b/\\056netrc"', '"a/\\011.netrc" "b/\\011.netrc"']) {
    write(ctl, name, `diff --git ${pathname}\n`);
    assert.equal(request('describe').files.find(f => f.name === name).hold, true);
  }
  write(ctl, name, patch);
  for (const file of ['done.json', 'group.json', 'owner.json']) write(pendingRoot, file, JSON.stringify({ ...receipt, run: pending }));
  fs.mkdirSync(path.join(pendingRoot, 'slot-edits'));
  write(pendingRoot, name, patch);
  write(ctl, 'output.log', 'first fixture output\n');
  write(pendingRoot, 'output.log', 'second fixture output\n');
  const grouped = request('describe-group', { ids: [run, pending] });
  assert.equal(grouped.length, 2);
  const primary = grouped[0].files.find(f => f.name === name);
  const member = 'patches/' + primary.sha256 + '.patch';
  assert.equal(grouped[1].files.find(f => f.name === name).sha256, primary.sha256);
  const entries = grouped.map(plan => ({ run: plan.run, files: plan.files.filter(f => f.name === 'output.log')
    .map(f => ({ ...f, member: 'runs/' + plan.run + '/output.log' })) }));
  entries[0].files.push({ ...primary, member });
  const combined = remote('bundle-group', { entries, manifest: '{}\n' });
  assert.equal(combined.status, 0, combined.stderr.toString());
  const unpack = spawnSync('tar', ['-tf', '-'], { input: combined.stdout, encoding: 'utf8' });
  assert.equal(unpack.status, 0, unpack.stderr);
  assert.deepEqual(unpack.stdout.trim().split('\n'), ['sha256.ndjson', `runs/${run}/output.log`, member, `runs/${pending}/output.log`]);
  assert.notEqual(remote('bundle-group', { entries, blocked: [pending] }).status, 0, 'pending run refuses the group');
  write(pendingRoot, 'output.log', 'changed after group planning');
  assert.notEqual(remote('bundle-group', { entries }).status, 0, 'changed source refuses the group');
  const streamed = spawnSync('python3', [path.join(tools, 'lib/devbox-archive-remote.py'), 'retire-stream'], {
    input: [ [run], [] ].map(blocked => JSON.stringify({ root: dir, run, blocked, cutoff: Date.now()/1000 - 86400,
      files: [primary], ref: 'refs/heads/runs', object: 'fixture', commit: 'fixture' })).join('\n') + '\n',
    encoding: 'utf8',
  });
  assert.equal(streamed.status, 0, streamed.stderr);
  const [blockedResult, completedResult] = streamed.stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(blockedResult, []);
  assert.equal(completedResult[0].name, name);

  const mini = spawnSync('python3', ['-c', `
import json, os, runpy, sys, time
from pathlib import Path
kit = runpy.run_path(sys.argv[1])['KitArchive']
archive = object.__new__(kit)
archive.landings = Path(sys.argv[2]) / 'kit-landings'
archive.paths = {}
archive.base = {'cutoff': time.time() - 86400}
run = archive.landings / 'preflight-fixture-123'
run.mkdir(parents=True)
report = run/'suites-1.json'
receipt = run/'preflight.json'
report.write_text('{"results":[]}')
receipt.write_text(json.dumps({'suiteReport':str(report), 'version':1, 'smoke':'pass'}))
old = time.time() - 172800
for p in (report, receipt): os.utime(p, (old, old))
rows = archive.ssh('list', {'maxRuns': 8})['runs']
assert len(rows) == 1
key = {'run': rows[0][1]}
plan = archive.ssh('describe', key)
ready = archive.landings/'ready'
ready.mkdir()
ref = ready/'fixture.json'
ref.write_text(json.dumps({'status':'queued', 'suiteReport':str(report)}))
proof = {**key, 'files': plan['files'], 'commit': 'fixture', 'ref': 'refs/heads/runs', 'object':'fixture'}
assert not archive.ssh('retire', proof) and report.exists()
ref.unlink()
assert archive.ssh('retire', proof) and not report.exists()
assert receipt.exists() and (run/'cold-archive.json').exists()
`, path.join(tools, 'devbox-bulk-archive.py'), dir], { encoding: 'utf8' });
  assert.equal(mini.status, 0, mini.stderr);
  const streaming = spawnSync('python3', ['-B', '-c', `
import hashlib, io, os, runpy, subprocess, sys, tarfile
from pathlib import Path
api = runpy.run_path(sys.argv[1]); wd = Path(sys.argv[2]); shared = wd/'stream-shared'
shared.mkdir()
lock = api['relay'].relay_slot
with lock(shared):
    contender = subprocess.run([sys.executable, '-B', '-c',
       'import runpy,sys; from pathlib import Path; lock=runpy.run_path(sys.argv[1])["relay"].relay_slot; lock(Path(sys.argv[2])).__enter__()',
       sys.argv[1], str(shared)], capture_output=True)
    assert contender.returncode and b'another archive relay' in contender.stderr
with lock(shared):
    pass

stream = io.BytesIO(); expected = {}
with tarfile.open(fileobj=stream, mode='w') as tar:
    for i in range(130):
        name = f'run{i}/output.log'
        raw = b'normal fixture output' if i not in (16, 129) else b'pass' + b'word: fixture-only-value\\n'
        if i == 33: raw = b'a' * 1024**2  # Long unbroken log line must not stall the clean siblings.
        info = tarfile.TarInfo(name); info.size = len(raw)
        tar.addfile(info, io.BytesIO(raw))
        expected[name] = {'size': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
bundle = wd/'screen.tar.zst'
with bundle.open('wb') as out:
    subprocess.run(['zstd', '-q', '-c'], input=stream.getvalue(), stdout=out, check=True)
before = set(wd.iterdir())
verify = api['safe_archive_members']
assert verify(bundle, expected, screen='group') == {'run16/output.log', 'run33/output.log', 'run129/output.log'}
assert set(wd.iterdir()) == before
assert not verify(bundle, expected)
expected['run0/output.log']['sha256'] = '0'*64
try:
    verify(bundle, expected)
except RuntimeError as err:
    assert 'digest mismatch' in str(err)
else:
    raise AssertionError('accepted wrong member hash')
`, path.join(tools, 'devbox-bulk-archive.py'), dir], { encoding: 'utf8', timeout: 20000 });
  assert.equal(streaming.status, 0, streaming.stderr || String(streaming.error));
  const resilience = spawnSync('python3', ['-B', '-c', `
import collections, contextlib, os, runpy, subprocess, sys, threading, time, types
from pathlib import Path
bulk, sweep = (runpy.run_path(p) for p in sys.argv[1:3])
page = lambda cold, end, retired=0, errors={}: {'coldBytes':cold,'endOfPageCycle':end,'retiredFiles':retired,'pageFailures':errors}
def drive(steps):
    iterator = iter(steps)
    outcome = sweep['pages'](lambda: next(iterator))
    assert next(iterator, None) is None
    return outcome
assert drive([(0,[page(100,False,1)]),(1,[]),(0,[page(0,True,1)])]) == ('failed',0), 'one failed page does not end pass'
assert drive([(0,[page(100,True,1)]),(0,[page(100,True)])]) == ('held',100), 'retry after progress, stop on full stalled cycle'
assert drive([(0,[page(10,False,errors={'retire':1})]),(0,[page(0,True,1)])]) == ('failed',0)
assert drive([(75,[])]) == ('busy',None)
assert drive([(1,[])]*3) == ('failed',None)
assert drive([(0,[page(0,True)])]) == ('ok',0)
threshold = 20*2**30
first = sweep['health']('failed',{},threshold+1)
assert first['pressure'] and not first['repeatedFailure']
assert sweep['health']('failed',first,None)['repeatedFailure']
assert not sweep['health']('ok',first,threshold)['pressure']
assert sweep['health']('busy',first,None)['consecutiveFailures'] == 1

late = Path(sys.argv[3])/'sweep-temp'; late.mkdir()
old = late/'devbox-archive-sweep.abc123'; old.mkdir(mode=0o700); (old/'cold-batch-abcdefgh').mkdir()
fresh = late/'devbox-archive-sweep.def456'; fresh.mkdir(mode=0o700)
foreign = late/'other-temp.abc123'; foreign.mkdir(mode=0o700)
now=time.time(); os.utime(old,(now-90000,now-90000)); os.utime(foreign,(now-90000,now-90000))
sweep['clean_orphans'](late,now)
assert not old.exists() and fresh.is_dir() and foreign.is_dir()

archive = object.__new__(bulk['GroupedArchive'])
archive.args = types.SimpleNamespace(continue_on_error=True)
archive.host = 'fixture'
archive.timing_lock = threading.Lock()
archive.failures = collections.Counter()
def stage(items):
    if 3 in items:
        raise bulk['ArchiveCommandError']('ssh', subprocess.CompletedProcess([],1,stderr=b'cold archive source operation refused: source-changed\\n'))
    return items
assert archive.recover_slices([1,2,3,4,5],stage,'bundle-group') == [1,2,4,5]
assert archive.failures['bundle-group'] == 1
@contextlib.contextmanager
def stream():
    yield None
archive.retire_stream = stream
def process(run, retire):
    if run == 2: raise RuntimeError('remote retirement refused')
    return run
assert archive.retire_lane([1,2,3],process) == [1,3]
assert archive.failures['retire'] == 1
`, path.join(tools, 'devbox-bulk-archive.py'), path.join(tools, 'devbox-archive-sweep.py'), dir], { encoding: 'utf8' });
  assert.equal(resilience.status, 0, resilience.stderr);
  console.log('opaque cold-archive, mini evidence, pending references, changed-byte guards and sweep recovery passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
