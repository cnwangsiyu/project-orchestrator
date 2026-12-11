"""Exercise the actual remote scheduler without host namespaces or cgroups."""
import importlib.util
import json
from pathlib import Path
import shlex
import subprocess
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

# The index can name deleted files, sparse exclusions, and gitlinks with
# no checkout. Initialized modules supply their own tracked files.
repo = root/'checkout'
module_repo = root/'module'
def git(directory, *args):
    return subprocess.check_output(['git', '-c', 'user.name=Fixture',
                                    '-c', 'user.email=fixture@example.invalid',
                                    '-c', 'protocol.file.allow=always', *args], cwd=directory)

for directory in (repo, module_repo):
    directory.mkdir()
    git(directory, 'init', '--template=')
(module_repo/'tracked').touch()
git(module_repo, 'add', 'tracked')
git(module_repo, 'commit', '-m', 'module')
for name in ('populated', 'uninitialized'):
    git(repo, 'submodule', 'add', str(module_repo), name)
(repo/'dir').mkdir()
(repo/'dir/source').touch()
(repo/'dir-link').symlink_to('dir', target_is_directory=True)
for name in ('deleted', 'excluded'):
    (repo/name).touch()
git(repo, 'add', '.')
git(repo, 'commit', '-m', 'source fixture')
git(repo, 'submodule', 'deinit', 'uninitialized')
git(repo, 'config', 'submodule.populated.active', 'false')
git(repo, 'update-index', '--skip-worktree', 'excluded')
for name in ('deleted', 'excluded'):
    (repo/name).unlink()
(repo/'overlay').touch()
source = dict(workspace=str(repo), untracked=['overlay'])
assert set(workers.source_files(source)) == {
    '.gitmodules', 'dir/source', 'dir-link', 'overlay', 'populated/tracked',
}
for name in ('../outside', str(root/'outside')):
    with patch.dict(source, untracked=[name]):
        try:
            workers.source_files(source)
        except ValueError:
            pass
        else:
            raise AssertionError('invalid source path accepted')
(repo/'escape').symlink_to(root, target_is_directory=True)
try:
    workers.source_files(dict(source, untracked=['escape/not-present']))
except ValueError:
    pass
else:
    raise AssertionError('escaping parent accepted')

# A copy failure stops new sandbox submissions, waits for in-flight units and
# retries only units that never started, preserving the original exit order.
serial = root/'serial'
def copy_failure(data, unit, index):
    if index != 1:
        raise workers.SourceCopyError
    return dict(unit=unit, exit=7, durationSec=1, limits='soft')

fallback = dict(control=str(root), workers=2, execution=dict(mode='sandboxed', width=2, limits='soft'),
                units=['first', 'second', 'third'], command=f'echo {{units}} >> {shlex.quote(str(serial))}')
assert workers.run_workers(fallback, copy_failure) == 7
receipt = json.loads((root/'units.json').read_text())
assert receipt['execution'] == dict(mode='mixed', width=2, serialWidth=1, limits='soft',
                                    reason='source-copy-failed')
assert serial.read_text().splitlines() == ['first', 'third']
assert {row['unit'] for row in receipt['units']} == {'first', 'second', 'third'}

for operation, error, reason in (
    ('source_files', ValueError, 'source-discovery-failed'),
    ('source_view', workers.SourceCopyError, 'source-copy-failed'),
):
    fallback = dict(source, control=str(root), units=['first'], command='true {units}', isolated=False)
    with patch.dict(workers.os.environ, TMPDIR=str(root)), \
            patch.object(workers, 'worker_capabilities', return_value=None), \
            patch.object(workers, operation, side_effect=error):
        try:
            workers.run(fallback)
        except SystemExit as exit:
            assert exit.code == 0
        else:
            raise AssertionError('expected runner exit')
    receipt = json.loads((root/'units.json').read_text())
    assert receipt['execution'] == dict(mode='serial', width=1, reason=reason)
    assert [row['unit'] for row in receipt['units']] == ['first']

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
    assert '--property=CPUWeight=75' in args
    assert not any(arg.startswith('--property=CPUQuota=') for arg in args)
    assert args[args.index(workers.CHECK_SCOPE)+2] == '75'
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

# Fractional reservations scale sharing priority without capping CPU usage.
for cpu, weight in [(0.001, 1), (0.75, 75), (1, 100), (6, 600), (128, 10000)]:
    assert workers.cpu_weight(cpu) == weight

# Execute the actual preflight against a synthetic delegated cgroup. An
# unlimited cpu.max is valid; only weight and memory controllers are required.
cgroup = root/'cgroup-fixture'
cgroup.mkdir()
(cgroup/'cpu.max').write_text('max 100000')
(cgroup/'cpu.weight').write_text('75')
(cgroup/'memory.max').write_text('536870912')
(cgroup/'memory.swap.max').write_text('0')
scope = 'fixture.scope'
real_path = type(root)
def scope_path(name):
    if name == '/proc/self/cgroup':
        return SimpleNamespace(read_text=lambda: '0::/parent/'+scope)
    if name == '/sys/fs/cgroup':
        return real_path(root)
    return real_path(name)

def check_scope(accepted, expected_cpu_max=None, ancestor_quotas=()):
    receipt = root/'scope-receipt.json'
    receipt.unlink(missing_ok=True)
    with patch.object(workers.pathlib, 'Path', side_effect=scope_path), \
            patch.object(workers.os, 'execv') as execute, \
            patch.object(workers.sys, 'argv', ['check', scope, '75', '536870912', str(receipt), '/bin/true']):
        try:
            exec(workers.CHECK_SCOPE, {})
        except SystemExit:
            assert not accepted
            execute.assert_not_called()
            assert not receipt.exists()
        else:
            assert accepted
            execute.assert_called_once_with('/bin/true', ['/bin/true'])
            assert json.loads(receipt.read_text()) == dict(mode='cgroup', cpuWeight=75,
                cpuMax=expected_cpu_max, ancestorCpuQuotas=list(ancestor_quotas),
                memoryMaxBytes=536870912, memorySwapMaxBytes=0)

parent = root/'parent'
parent.mkdir()
cgroup.rename(parent/scope)
cgroup = parent/scope
check_scope(True, 'max 100000')
(parent/'cpu.max').write_text('250000 100000')
(cgroup/'cpu.max').write_text('75000 100000')
check_scope(True, '75000 100000', ['250000 100000'])
(parent/'cpu.max').unlink()
(cgroup/'cpu.max').unlink()
check_scope(True)
for name, value in [('cpu.weight', '100'), ('memory.max', '536870913'), ('memory.swap.max', '1')]:
    original = (cgroup/name).read_text()
    (cgroup/name).write_text(value)
    check_scope(False)
    (cgroup/name).write_text(original)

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
    assert data['affinities'] == ['3,5,9,11'] * data['workers']
    assert probe.call_args_list[1].args[0][0] == '/fixture/systemd-run'
    assert probe.call_args.args[0][:4] == ['/fixture/nice', '-n', '5', '/fixture/taskset']
    assert probe.call_args.args[0][4:6] == ['-c', '3,5,9,11']
with patch.object(workers, 'probe', return_value=False):
    assert workers.worker_capabilities(data) == 'bubblewrap-probe-failed'
with patch.object(workers, 'probe', return_value=True), \
        patch.object(Path, 'is_file', return_value=True), \
        patch.object(workers.shutil, 'which', return_value='/fixture/systemd-run'):
    assert workers.worker_capabilities(data) is None
    assert data['limits'] == 'cgroup'

data.update(limits='soft', softAffinity=data['affinities'][0])
with patch.dict(workers.os.environ, env), \
        patch.object(workers, 'run_soft', return_value=(-9, {'resourceFailure': 'memory'})) as run_soft:
    failed = workers.run_unit(data, 'large.test', 0)
assert run_soft.call_args.args[0][:7] == ['/fixture/nice', '-n', '5', '/fixture/taskset', '-c', '3,5,9,11', str(pinned)]
assert run_soft.call_args.args[1] == 536870912
assert failed['exit'] == 137 and failed['limits'] == 'soft'
assert failed['resourceFailure'] == 'memory' and failed['cpuAffinity'] == '3,5,9,11'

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

# The same RSS above the old observation budget is allowed under a generous
# runtime ceiling. A continuous runaway above that ceiling still terminates.
for rss, expected, ceiling in [(120, 0, 150), (180, -9, 150)]:
    process = SimpleNamespace(pid=123, returncode=None)
    with patch.object(workers.subprocess, 'Popen') as popen, \
            patch.object(workers.os, 'wait4', side_effect=[(0, 0, None)]*(3 if expected else 4)+[(123, 9 if expected else 0, usage)]), \
            patch.object(workers.os, 'kill') as kill, \
            patch.object(workers.time, 'monotonic', side_effect=range(6)), \
            patch.object(workers.time, 'sleep'), \
            patch.object(workers, 'process_tree_usage', return_value=(rss, 0.1)):
        popen.return_value.__enter__.return_value = process
        code, metrics = workers.run_soft(['/fixture/bwrap'], ceiling, grace_seconds=2)
    assert code == expected
    if expected:
        kill.assert_called_once_with(process.pid, workers.signal.SIGKILL)
        assert metrics['resourceFailure'] == 'memory'
    else:
        kill.assert_not_called()
        assert 'resourceFailure' not in metrics
