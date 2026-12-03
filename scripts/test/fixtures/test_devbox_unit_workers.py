"""Exercise the actual remote scheduler without host namespaces or cgroups."""
import importlib.util
import json
from pathlib import Path
import sys
import threading
from types import SimpleNamespace
from unittest.mock import patch

module = Path(__file__).resolve().parents[2]/'lib/devbox-unit-workers.py'
spec = importlib.util.spec_from_file_location('unit_workers', module)
workers = importlib.util.module_from_spec(spec)
spec.loader.exec_module(workers)

root = Path(sys.argv[1])
running = 0
peak = 0
started = []
lock = threading.Lock()
ready = threading.Barrier(2, timeout=5)

def runner(data, unit, index):
    global running, peak
    with lock:
        running += 1
        started.append(unit)
        peak = max(peak, running)
    if index < 2:
        ready.wait()
    with lock:
        running -= 1
    return {'unit': unit, 'exit': 7 if unit == 'long' else 0, 'durationSec': 1}

units = ['long', 'medium', 'tail', 'short']
assert workers.run_workers(dict(control=str(root), units=units, workers=2), runner) == 7
receipt = json.loads((root/'units.json').read_text())
assert receipt['run'] == root.name
assert {row['unit'] for row in receipt['units']} == set(units)
assert set(started[:2]) == {'long', 'medium'}
assert peak == 2

# Inspect the real launcher argv with fixture executables. No namespaces,
# process supervision, or systemd resources are needed on the test machine.
calls = []
env = {'TMPDIR': str(root)}
data = dict(control=str(root), cpu=0.75, memory=536870912, isolated=False, source=str(root),
            workspace=str(root), toolchains=str(root/'missing'), inputMap=None,
            command='printf %s {units}', env={'HOME': '/ignored', 'GRADLE_OPTS': '-Dexample=true'},
            bwrap='/fixture/bwrap', limits='cgroup', workers=3)

def record_run(args, **kwargs):
    calls.append(args)
    return SimpleNamespace(returncode=0)

with patch.dict(workers.os.environ, env), patch.object(workers.shutil, 'which', side_effect=lambda name: '/fixture/'+name), \
        patch.object(workers.subprocess, 'run', side_effect=record_run):
    first = workers.run_unit(data, "a file's.test", 0)
    second = workers.run_unit(data, 'other.test', 1)
for args in calls:
    assert '--property=CPUQuota=75.0%' in args
    assert '--property=MemoryMax=536870912' in args
    assert '--property=MemorySwapMax=0' in args
    assert '--unshare-all' in args
    assert '--ro-bind' in args and '/src' in args
    assert args[args.index('HOME')+1] == '/work/home'
    assert args[args.index('PORT')+1] == '0'
    assert args[args.index('GRADLE_OPTS')+1] == '-Dexample=true -Dorg.gradle.workers.max=1'
    assert '/ignored' not in args
    assert args.index('--bind') < args.index('/work') < args.index('/src')
assert calls[0][calls[0].index('--bind')+1] != calls[1][calls[1].index('--bind')+1]
assert first['workspace'] != second['workspace']
assert first['limits'] == 'cgroup'
assert all(not Path(args[args.index('--bind')+1]).exists() for args in calls)

# A versioned runner installation takes precedence over PATH. A missing or
# privileged installation falls back to the normal executable lookup.
data['toolchains'] = str(root)
pinned = root/('bubblewrap-'+workers.BWRAP_VERSION)/'bin/bwrap'
pinned.parent.mkdir(parents=True)
with patch.object(workers.shutil, 'which', return_value='/fixture/bwrap'):
    assert workers.find_bwrap(root) == '/fixture/bwrap'
    pinned.touch(mode=0o755)
    assert workers.find_bwrap(root) == str(pinned)
    pinned.chmod(0o4755)
    assert workers.find_bwrap(root) == '/fixture/bwrap'
    pinned.chmod(0o755)
with patch.object(workers.shutil, 'which', side_effect=lambda name: '/fixture/'+name), \
        patch.object(workers.os, 'sched_getaffinity', return_value={3, 5, 9, 11}, create=True), \
        patch.object(Path, 'is_file', return_value=True), \
        patch.object(workers, 'probe', side_effect=[True, False, True]) as probe:
    assert workers.worker_capabilities(data) is None
    assert data['limits'] == 'soft'
    assert data['bwrap'] == str(pinned)
    assert len(set(data['affinities'])) == 2
    assert probe.call_args_list[1].args[0][0] == '/fixture/systemd-run'
    assert probe.call_args.args[0][:4] == ['/fixture/nice', '-n', '5', '/fixture/taskset']
with patch.object(workers, 'probe', return_value=False):
    assert workers.worker_capabilities(data) == 'bubblewrap-probe-failed'
with patch.object(workers, 'probe', return_value=True), \
        patch.object(Path, 'is_file', return_value=True), \
        patch.object(workers.shutil, 'which', return_value='/fixture/systemd-run'):
    assert workers.worker_capabilities(data) is None
    assert data['limits'] == 'cgroup'

data.update(limits='soft', softAffinity='5')
with patch.dict(workers.os.environ, env), \
        patch.object(workers, 'run_soft', return_value=(-9, {'resourceFailure': 'memory'})) as run_soft:
    failed = workers.run_unit(data, 'large.test', 0)
assert run_soft.call_args.args[0][:7] == ['/fixture/nice', '-n', '5', '/fixture/taskset', '-c', '5', str(pinned)]
assert failed['exit'] == 137 and failed['limits'] == 'soft'
assert failed['resourceFailure'] == 'memory' and failed['cpuAffinity'] == '5'

# Verify the tree sum includes children started by other threads and skips
# stale child entries, including an already-reused PID in another tree.
proc = root/'proc-fixture'
for pid, parent, pages, threads in [(10, 1, 3, {10: '11 12 13', 50: '14 11'}),
                                     (11, 10, 5, {11: ''}),
                                     (13, 99, 100, {13: ''}),
                                     (14, 10, 7, {14: ''})]:
    for tid, children in threads.items():
        task = proc/str(pid)/'task'/str(tid)
        task.mkdir(parents=True)
        (task/'children').write_text(children)
    fields = ['S', str(parent), *['0']*19, str(pages)]
    fields[11:15] = ['3', '2', '4', '1']
    (proc/str(pid)/'stat').write_text(str(pid)+' (name with ) spaces) '+' '.join(fields))
assert workers.process_tree_usage(10, proc) == (
    15*workers.os.sysconf('SC_PAGE_SIZE'), 30/workers.os.sysconf('SC_CLK_TCK'))

# A brief overage resets the timer. Only the direct child belonging to this
# unit is signalled after a later continuous breach.
usage = SimpleNamespace(ru_maxrss=0, ru_utime=0.1, ru_stime=0.05)
process = SimpleNamespace(pid=123, returncode=None)
with patch.object(workers.subprocess, 'Popen') as popen, \
        patch.object(workers.os, 'wait4', side_effect=[(0, 0, None)]*6+[(123, 9, usage)]), \
        patch.object(workers.os, 'kill') as kill, \
        patch.object(workers.time, 'monotonic', side_effect=range(8)), \
        patch.object(workers.time, 'sleep'), \
        patch.object(workers, 'process_tree_usage', side_effect=[
            (120, 0.15), (120, 0.3), (90, 0.4), (120, 0.2), (130, 0.3), (140, 0.5)]):
    popen.return_value.__enter__.return_value = process
    code, metrics = workers.run_soft(['/fixture/bwrap'], 100, grace_seconds=2)
assert code == -9 and metrics['resourceFailure'] == 'memory' and metrics['peakRssBytes'] == 140
assert metrics['cpuCores'] == 0.5/7
kill.assert_called_once_with(process.pid, workers.signal.SIGKILL)
