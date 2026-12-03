"""Exercise the actual remote scheduler without host namespaces or cgroups."""
import importlib.util
import json
from pathlib import Path
import sys
import threading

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
from unittest.mock import patch
from types import SimpleNamespace

calls = []
env = {'TMPDIR': str(root)}
data = dict(control=str(root), cpu=0.75, memory=536870912, isolated=False, source=str(root),
            workspace=str(root), toolchains=str(root/'missing'), inputMap=None,
            command='printf %s {units}', env={'HOME': '/ignored', 'GRADLE_OPTS': '-Dexample=true'})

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
assert all(not Path(args[args.index('--bind')+1]).exists() for args in calls)
