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
  // The hourly list also reports how full the nested-repository quarantine is.
  assert.deepEqual([later.nestedQuarantine.entries, later.nestedQuarantine.overHalf], [0, false]);
  const nested = path.join(dir, 'nested-quarantine/entry'); fs.mkdirSync(path.join(nested, 'payload'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'source.json'), JSON.stringify({ bytes: 21 * 2 ** 30 }));
  assert.deepEqual([request('list').nestedQuarantine.bytes, request('list').nestedQuarantine.overHalf], [21 * 2 ** 30, true]);
  fs.writeFileSync(path.join(nested, 'source.json'), '{'); assert.equal(request('list').nestedQuarantine, null, 'a damaged receipt does not stop the sweep');
  fs.rmSync(path.dirname(nested), { recursive: true });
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
import collections, contextlib, json, os, runpy, subprocess, sys, threading, time, types
from pathlib import Path
bulk, sweep = (runpy.run_path(p) for p in sys.argv[1:3])
page = lambda cold, end, retired=0, errors={}, deferred=(): {'coldBytes':cold,'endOfPageCycle':end,'retiredFiles':retired,'pageFailures':errors,'deferredRuns':list(deferred)}
def drive(steps):
    iterator = iter(steps)
    outcome = sweep['pages'](lambda: next(iterator))
    assert next(iterator, None) is None
    return outcome
def drive_candidates(steps):
    calls = []
    iterator = iter(steps)
    def run_page(candidates=None):
        calls.append(candidates)
        return next(iterator)
    outcome = sweep['pages'](run_page)
    assert next(iterator, None) is None
    return outcome, calls
assert drive([(0,[page(100,False,1)]),(1,[]),(0,[page(0,True,1)])]) == ('failed',0), 'one failed page does not end pass'
assert drive([(0,[page(100,True,1)])]) == ('held',100), 'retirement without deferred candidates stops immediately'
assert drive([(0,[page(10,False,errors={'retire':1})]),(0,[page(0,True,1)])]) == ('failed',0)
assert drive([(75,[])]) == ('busy',None)
assert drive([(1,[])]*3) == ('failed',None)
assert drive([(0,[page(0,True)])]) == ('ok',0)
cases = [(0,[page(100,True,1,deferred=('r1','r2'))]),(0,[page(100,True,1,deferred=())])]
assert drive_candidates(cases) == (('held',100), [None, ['r1','r2']]), 'revisit only deferred candidates'
cases = [(0,[page(100,False,1,deferred=('old',))]),(0,[page(100,True,1,deferred=('new',))]),(0,[page(100,True,0,deferred=())])]
assert drive_candidates(cases) == (('held',100), [None, None, ['new','old']]), 'revisit accumulates deferred candidates across one cycle, then stops without progress'
cases = [(0,[page(100,True,1,deferred=('b',))]),(0,[page(100,True,0,deferred=())])]
assert drive_candidates(cases) == (('held',100), [None, ['b']]), 'revisit stops when a round retires nothing'
many = [f'r{i:05d}' for i in range(600)]
cases = [(0,[page(100,True,1,deferred=many)]),(0,[page(100,True,1,deferred=())]),(0,[page(100,True,1,deferred=())])]
outcome, calls = drive_candidates(cases)
assert outcome == ('held',100) and len(calls) == 3 and calls[0] is None
assert len(calls[1]) == 512 and len(calls[2]) == 88 and sorted(calls[1]+calls[2]) == many, 'revisit chunks bounded batches'
threshold = 20*2**30
first = sweep['health']('failed',{},threshold+1)
assert first['pressure'] and not first['repeatedFailure']
assert sweep['health']('failed',first,None)['repeatedFailure']
assert not sweep['health']('ok',first,threshold)['pressure']
assert sweep['health']('busy',first,None)['consecutiveFailures'] == 1
assert 'RETIRED' not in sweep and 'retired' not in sweep['Sweep'].__dict__, 'retired root stage removed'

# Least-free-percentage order uses fresh metrics first and host facts as fallback.
ordered = Path(sys.argv[3])/'ordered'; ordered.mkdir(exist_ok=True)
(ordered/'archive'/'metrics').mkdir(parents=True, exist_ok=True)
hosts = list(sweep['HOSTS'])
(ordered/'devbox-hosts.json').write_text(json.dumps({
    hosts[0]: {'freeGiB': 50, 'totalGiB': 100},
    hosts[1]: {'freeGiB': 60, 'totalGiB': 100},
    hosts[2]: {'freeGiB': 20, 'totalGiB': 100},
}))
assert sweep['ordered_hosts'](ordered) == [hosts[2], hosts[0], hosts[1]]
(ordered/'archive'/'metrics'/f'{hosts[0]}.json').write_text(json.dumps({'freeBytes': 10, 'totalBytes': 100}))
(ordered/'archive'/'metrics'/f'{hosts[1]}.json').write_text(json.dumps({'freeBytes': 70, 'totalBytes': 100}))
assert sweep['ordered_hosts'](ordered) == [hosts[0], hosts[2], hosts[1]]
(ordered/'archive'/'metrics'/f'{hosts[0]}.json').write_text(json.dumps({'freeBytes': 'bad', 'totalBytes': 100}))
for metric in (ordered/'archive'/'metrics').glob('*.json'): metric.unlink()
(ordered/'devbox-hosts.json').write_text(json.dumps({hosts[0]: {'freeGiB': 50, 'totalGiB': 100}, hosts[1]: {'freeGiB': 60, 'totalGiB': 100}}))
assert sweep['ordered_hosts'](ordered) == [hosts[0], hosts[1], hosts[2]], 'unknown hosts keep declared order after known hosts'

# Live host drains run concurrently, one iteration per host.
class ParallelProbe:
    def __init__(self):
        self.lock, self.active, self.peak = threading.Lock(), 0, 0
        self.barrier = threading.Barrier(len(hosts))
    def live(self, host):
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
        self.barrier.wait(timeout=10)
        with self.lock:
            self.active -= 1
        return host != hosts[1]
probe = ParallelProbe()
assert sweep['run_lives'](probe, hosts) == ['live '+hosts[1]] and probe.peak == len(hosts)
class RaisingProbe:
    def live(self, host):
        if host == hosts[0]: raise RuntimeError('fixture')
        return host != hosts[2]
assert sweep['run_lives'](RaisingProbe(), hosts) == ['live '+hosts[0], 'live '+hosts[2]]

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

  const held = spawnSync('python3', ['-B', '-c', `
import concurrent.futures, json, os, runpy, subprocess, sys, threading, time, types
from pathlib import Path
bulk = runpy.run_path(sys.argv[1])
remote_script = sys.argv[2]
work = Path(sys.argv[3]).resolve()
shared = work/'held-shared'; (shared/'archive').mkdir(parents=True)
run = 'aaaaaaaa-1111-2222-3333-444444444444'
root = work/'held-runs'
ctl = root/'runs'/run; (ctl/'slot-edits').mkdir(parents=True)
stem = 'a'*16 + '-' + 'b'*32
stamp = 1_700_000_000
def put(name, text):
    p = ctl/name
    p.write_text(text)
    os.chmod(p, 0o600)
    os.utime(p, (stamp, stamp))
    return p
for name in ('done.json', 'owner.json', 'group.json'):
    put(name, json.dumps({'gone': True, 'run': run, 'pid': 2147483647, 'start': '12'}))
log = put('output.log', 'pass' + 'word: fixture-held-value\\n')
meta = put('slot-edits/'+stem+'.json', '{"version":1}')
patch = put('slot-edits/'+stem+'.patch', 'diff --git a/x b/x\\n')

def remote(op, details=None):
    request = {'root': str(root), 'run': run, 'cutoff': time.time()-86400, 'blocked': [], 'maxRuns': 8, **(details or {})}
    result = subprocess.run([sys.executable, remote_script, op], input=json.dumps(request).encode(), capture_output=True)
    assert result.returncode == 0, result.stderr.decode()
    return json.loads(result.stdout)

desc = remote('describe')
assert {f['name'] for f in desc['files']} == {'done.json','owner.json','group.json','output.log','slot-edits/'+stem+'.json','slot-edits/'+stem+'.patch'}, desc
assert all('mtime' in f and 'inode' in f for f in desc['files'])
assert [row[1] for row in remote('list', {'payloadFirst': True})['runs']] == [run]

a = object.__new__(bulk['GroupedArchive'])
a.host = '10.0.0.1'
a.args = types.SimpleNamespace(root=None, shared=shared, cursor=False, inventory=False, payload_first=True,
                               largest_first=True, verified_patches_only=False, max_runs=8, batch_gib=1)
a.screen_version = bulk['screen_version']()
a.held, a.held_lock, a.held_dirty = {}, threading.Lock(), False
files = {f['name']: f for f in desc['files']}
observed = {name: a.held_key(f) for name, f in files.items() if a.held_key(f)}
retiring = {'output.log', 'slot-edits/'+stem+'.json', 'slot-edits/'+stem+'.patch'}
a.observed, a.retiring = {run: observed}, {run: retiring}
text = [{'run': run, 'files': [dict(f, member='runs/'+run+'/'+f['name'])
         for name, f in files.items() if not name.endswith('.patch')]}]
a.record_held(text, {'runs/'+run+'/output.log'})
assert a.held_dirty and run in a.held
a.save_held(); a.held_dirty = False
saved = json.loads(a.held_file().read_text())
assert saved['screenVersion'] == a.screen_version
entry = saved['runs'][run]
assert set(entry['held']) == {'output.log'}, entry
assert set(entry['kept']) == {'done.json','owner.json','group.json'}, entry

def listed(version=None, cache=True):
    details = {'payloadFirst': True}
    if cache:
        details.update(held={run: entry}, heldVersion=version or a.screen_version, screenVersion=version or a.screen_version)
    return [row[1] for row in remote('list', details)['runs']]

assert listed() == [run], 'unretired local files make the run eligible again'
meta.unlink(); patch.unlink()
assert listed() == [], 'unchanged held run is skipped once the expected files remain'
assert listed(cache=False) == [run]
assert [row[1] for row in remote('list', {'payloadFirst': True, 'held': {run: entry},
    'heldVersion': 'old', 'screenVersion': 'new'})['runs']] == [run], 'a mismatched cache version is ignored'
snapshot = remote('list', {'payloadFirst': True, 'held': {run: entry}, 'heldVersion': a.screen_version, 'screenVersion': a.screen_version})
assert snapshot['coldBytes'] > 0 and snapshot['runs'] == [], 'held bytes still count toward the backlog'
a.held = a.load_held()
assert a.held == {run: entry}
stale_cache = dict(saved); stale_cache['screenVersion'] = 'older-rules'
a.held_file().write_text(json.dumps(stale_cache))
assert a.load_held() == {}, 'a new screening version discards the local held cache'

original = log.stat()
os.utime(log, (original.st_mtime_ns + 5_000_000_000, original.st_mtime_ns + 5_000_000_000))
assert listed() == [run], 'mtime change makes the run eligible again'
os.utime(log, ns=(original.st_atime_ns, original.st_mtime_ns))
assert listed() == []
log.write_text('pass' + 'word: fixture-held-value\\nmore\\n')
os.utime(log, ns=(original.st_atime_ns, original.st_mtime_ns))
assert listed() == [run], 'size change makes the run eligible again'
log.write_text('pass' + 'word: fixture-held-value\\n')
os.utime(log, ns=(original.st_atime_ns, original.st_mtime_ns))
assert listed() == []
backup = ctl/'.output-original'
os.link(log, backup)
replacement = ctl/'.replacement'
replacement.write_bytes(log.read_bytes())
os.utime(replacement, ns=(original.st_atime_ns, original.st_mtime_ns))
os.replace(replacement, log)
assert listed() == [run], 'inode change makes the run eligible again'
os.replace(backup, log)
assert listed() == []
extra = put('usage.json', '{"fixture": true}')
assert listed() == [run], 'a new local file makes the run eligible again'
extra.unlink()
assert listed() == []

a.held = {run: entry}
assert set(a.held[run]['held']) == {'output.log'}
planned = [dict(files[name]) for name in ('done.json', 'output.log', 'slot-edits/'+stem+'.json')]
kept = a.filter_held(run, planned)
assert [f['name'] for f in kept] == ['slot-edits/'+stem+'.json'], kept
changed = dict(files['output.log']); changed['mtime'] = str(int(changed['mtime']) + 99)
kept = a.filter_held(run, [changed])
assert [f['name'] for f in kept] == ['output.log'] and 'output.log' not in a.held.get(run, {}).get('held', {})

a.held = {run: entry}
a.record_held(text, set())
assert run not in a.held, 'a held file that becomes safe leaves the cache'

# A cached held entry never replaces fresh retirement proofs.
stale = dict(files['output.log'], member='runs/'+run+'/output.log')
log.write_text('changed after planning\\n')
os.utime(log, (stamp, stamp))
assert remote('retire', {'files': [stale], 'ref': 'refs/heads/runs', 'object': 'fixture', 'commit': 'fixture',
                         'held': {run: entry}, 'heldVersion': a.screen_version, 'screenVersion': a.screen_version}) == []
assert log.exists(), 'cached held state never authorizes deletion'

# Concurrent index writers and readers keep every row intact.
race = work/'race-shared'; (race/'archive').mkdir(parents=True)
writer = '''
import json, runpy, sys
from pathlib import Path
api = runpy.run_path(sys.argv[1]); shared = Path(sys.argv[2]); who = int(sys.argv[3])
for n in range(25):
    api['append'](shared, [{'writer': who, 'n': n, 'pad': 'x'*512}])
'''
def write_rows(who):
    result = subprocess.run([sys.executable, '-c', writer, sys.argv[1], str(race), str(who)], capture_output=True)
    assert result.returncode == 0, result.stderr.decode()
procs = [threading.Thread(target=write_rows, args=(i,)) for i in range(8)]
for p in procs: p.start()
for p in procs: p.join()
rows = [json.loads(line) for line in (race/'archive/index.ndjson').read_text().splitlines()]
assert len(rows) == 200 and {(r['writer'], r['n']) for r in rows} == {(w, n) for w in range(8) for n in range(25)}
(race/'archive/index.ndjson').write_text('')
reader = '''
import fcntl, json, os, sys
from pathlib import Path
path = Path(sys.argv[1])/'archive/index.ndjson'
for _ in range(80):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as stream:
        fcntl.flock(stream.fileno(), fcntl.LOCK_SH)
        for line in stream:
            json.loads(line)
'''
stop = threading.Event()
def read_rows():
    delay = 0.0
    while not stop.is_set():
        result = subprocess.run([sys.executable, '-c', reader, str(race)], capture_output=True)
        assert result.returncode == 0, result.stderr.decode()
        delay += 1
        time.sleep(0.005)
reading = threading.Thread(target=read_rows)
reading.start()
writers = [threading.Thread(target=write_rows, args=(100+i,)) for i in range(4)]
for t in writers: t.start()
for t in writers: t.join()
stop.set(); reading.join()
rows = [json.loads(line) for line in (race/'archive/index.ndjson').read_text().splitlines()]
assert len(rows) == 100

# Concurrent per-host health and held-cache writes stay atomic.
sweep = runpy.run_path(sys.argv[4])
health = work/'health-shared'; (health/'archive').mkdir(parents=True)
with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
    list(pool.map(lambda i: sweep['write_health'](health, sweep['HOSTS'][i % 3], 'ok', 12345), range(60)))
for host in sweep['HOSTS']:
    row = json.loads((health/'archive/sweep-status'/(host+'.json')).read_text())
    assert row['host'] == host and row['status'] == 'ok' and row['coldBytes'] == 12345
# The sweep log names a quarantine that is over half full, and stays silent otherwise.
host = sweep['HOSTS'][0]; (health/'archive/metrics').mkdir()
for use, expected in ((None, ''), (dict(overHalf=False), ''), (dict(overHalf=True, path='/r/nested-quarantine', entries=7, entryLimit=12, bytes=2**30, byteLimit=40*2**30),
        f'NESTED QUARANTINE ALERT {host}: /r/nested-quarantine is over half full: 7 of 12 entries, 1.0 of 40 GiB')):
    (health/'archive/metrics'/(host+'.json')).write_text(json.dumps(dict(nestedQuarantine=use)))
    heard = []; sweep['warn_quarantine'].__globals__['emit'] = lambda text, **options: heard.append(text)
    sweep['warn_quarantine'](health, host)
    assert len(heard) == bool(expected) and all(text.startswith(expected) for text in heard), heard
stop = threading.Event(); errors = []
def read_cache():
    while not stop.is_set():
        try:
            json.loads(a.held_file().read_text())
        except Exception as error:
            errors.append(error)
a.held = {run: entry}
reader_thread = threading.Thread(target=read_cache); reader_thread.start()
for _ in range(40): a.save_held()
stop.set(); reader_thread.join()
assert not errors, errors
print('held cache, deferred revisits, host ordering, parallel lives and concurrent journal writes passed')
`, path.join(tools, 'devbox-bulk-archive.py'), path.join(tools, 'lib/devbox-archive-remote.py'), dir,
    path.join(tools, 'devbox-archive-sweep.py')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(held.status, 0, held.stderr);

  const summary = spawnSync('python3', ['-B', '-c', `
import contextlib, importlib.util, io, os, sys
from pathlib import Path
work = Path(sys.argv[2]).resolve()/'sweep-summary'
work.mkdir()
shared = work/'shared'; (shared/'archive').mkdir(parents=True)
(shared/'archive'/'sweep.enabled').write_text('')
scratch = work/'tmp'; scratch.mkdir()
os.environ['RULES_SHARED'] = str(shared)
os.environ['TMPDIR'] = str(scratch)
spec = importlib.util.spec_from_file_location('sweep_summary_fixture', sys.argv[1])
sweep = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sweep)
hosts = list(sweep.HOSTS)
class FakeSweep:
    def __init__(self, shared, scratch): pass
    def live(self, host): return host != hosts[1]
    def quarantine(self, host): return host != hosts[2]
    def mini(self): return False
sweep.Sweep = FakeSweep
err = io.StringIO()
with contextlib.redirect_stderr(err):
    rc = sweep.main([])
assert rc == 1, rc
lines = [line for line in err.getvalue().splitlines() if 'failed stages:' in line]
expected = f'archive sweep failed stages: live {hosts[1]}, quarantine {hosts[2]}, Mini'
assert lines == [expected], err.getvalue()
print('sweep failure summary names every failed stage')
`, path.join(tools, 'devbox-archive-sweep.py'), dir], { encoding: 'utf8', timeout: 30000 });
  assert.equal(summary.status, 0, summary.stderr);

  const kitMini = spawnSync('python3', ['-B', '-c', `
import hashlib, importlib.util, json, os, subprocess, sys, time
from pathlib import Path
from types import SimpleNamespace
bulk_script = Path(sys.argv[1]).resolve()
work = Path(sys.argv[2]).resolve()/'kit-mini-main'
work.mkdir()
origin = work/'kit-origin.git'; source = work/'kit-source'
env = dict(os.environ, GIT_AUTHOR_NAME='Fixture', GIT_COMMITTER_NAME='Fixture',
           GIT_AUTHOR_EMAIL='fixture@example.test', GIT_COMMITTER_EMAIL='fixture@example.test',
           GIT_CONFIG_GLOBAL='/dev/null', GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_COUNT='0', GIT_TERMINAL_PROMPT='0',
           GIT_NO_LAZY_FETCH='1', GIT_LFS_SKIP_SMUDGE='1')
def git(*args, cwd=None):
    result = subprocess.run(['git', *([] if cwd is None else ['-C', str(cwd)]), *args],
                            capture_output=True, text=True, env=env)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()
subprocess.run(['git', 'init', '-q', '--bare', str(origin)], check=True, env=env)
subprocess.run(['git', 'init', '-q', '-b', 'runs', str(source)], check=True, env=env)
(source/'.gitattributes').write_text('*.tar.zst filter=lfs diff=lfs merge=lfs -text\\n')
git('add', '.', cwd=source)
git('commit', '-qm', 'seed', cwd=source)
git('remote', 'add', 'origin', str(origin), cwd=source)
git('push', '-q', 'origin', 'runs', cwd=source)

shared = work/'kit-shared'; shared.mkdir()
run = shared/'kit-landings'/'preflight-fixture-123'; run.mkdir(parents=True)
report = run/'suites-1.json'; receipt = run/'preflight.json'
report.write_text('{"results":[]}\\n')
receipt.write_text(json.dumps({'suiteReport': str(report), 'version': 1, 'smoke': 'pass'}))
old = time.time()-172800
os.utime(report, (old, old)); os.utime(receipt, (old, old))
scratch = work/'kit-scratch'; scratch.mkdir()

spec = importlib.util.spec_from_file_location('devbox_bulk_archive_fixture', bulk_script)
bulk = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = bulk
spec.loader.exec_module(bulk)
origin_url = origin.as_uri(); archive_url = (work/'archive').as_uri()
bulk.ORIGIN, bulk.URL = origin_url, archive_url
BaseKit = bulk.KitArchive
class Kit(BaseKit):
    def git(self, *args, **kwargs):
        flat = ' '.join(str(arg) for arg in args)
        assert 'code.byted.org' not in flat, f'refused real archive origin: {flat}'
        prefix = args[:2] if len(args) >= 2 and args[0] == '-C' else ()
        cmd = args[len(prefix):]
        if cmd[:2] == ('lfs', 'env'):
            return SimpleNamespace(returncode=0, stderr=b'', stdout=f'Endpoint={archive_url}.git/info/lfs (fixture)\\n'.encode())
        if cmd[:2] in (('lfs', 'install'), ('lfs', 'prune')):
            return SimpleNamespace(returncode=0, stderr=b'', stdout=b'')
        if cmd[:2] == ('lfs', 'fetch'):
            include, commit = cmd[cmd.index('--include')+1], cmd[-1]
            pointer = super().git(*prefix, 'show', f'{commit}:{include}').stdout.decode()
            match = bulk.LFS.fullmatch(pointer)
            assert match, pointer
            sha = match[1]
            src = self.repo/'.git'/'lfs'/'objects'/sha[:2]/sha[2:4]/sha
            dst = self.proofs/'lfs'/'objects'/sha[:2]/sha[2:4]/sha
            assert src.is_file(), src
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(src.read_bytes())
            return SimpleNamespace(returncode=0, stderr=b'', stdout=b'')
        assert cmd[:1] != ('lfs',), f'unhandled lfs command: {cmd}'
        if cmd[:3] == ('add', '--sparse', '--') and len(cmd) == 4 and cmd[3].endswith('.tar.zst'):
            file = self.repo/cmd[3]
            data = file.read_bytes()
            if not data.startswith(b'version https://git-lfs.github.com/spec/v1\\n'):
                sha = hashlib.sha256(data).hexdigest()
                obj = self.repo/'.git'/'lfs'/'objects'/sha[:2]/sha[2:4]/sha
                obj.parent.mkdir(parents=True, exist_ok=True)
                obj.write_bytes(data)
                file.write_text(f'version https://git-lfs.github.com/spec/v1\\noid sha256:{sha}\\nsize {len(data)}\\n')
        kwargs.setdefault('check', True)
        return super().git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', *args, **kwargs)
bulk.KitArchive = Kit
sys.argv = ['devbox-bulk-archive.py', '--kit-mini', '--batch-gib', '0.25', '--max-runs', '32',
            '--shared', str(shared), '--scratch', str(scratch), '--cursor']
bulk.main()

assert not report.exists(), 'verified preflight report was not retired'
assert (run/'cold-archive.json').exists()
rows = [json.loads(line) for line in (shared/'archive/index.ndjson').read_text().splitlines()]
verified = [row for row in rows if row.get('verified_at')]
assert verified and verified[0]['host'] == 'mini' and verified[0]['storage'] == 'git-lfs'
assert verified[0]['archiveSha256'] and verified[0]['archiveSize'] > 0
tree = git('ls-tree', '-r', '--name-only', 'runs', cwd=origin).splitlines()
assert verified[0]['runBundle'] in tree, (verified[0]['runBundle'], tree)
print('kit-mini main path cloned the local bare origin, archived, verified and retired')
`, path.join(tools, 'devbox-bulk-archive.py'), dir], { encoding: 'utf8', timeout: 60000 });
  assert.equal(kitMini.status, 0, kitMini.stderr);

  console.log('opaque cold-archive, mini evidence, pending references, changed-byte guards and sweep recovery passed');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
