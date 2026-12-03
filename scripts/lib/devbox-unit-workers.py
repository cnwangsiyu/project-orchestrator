"""Run exact source units in lease-bounded Linux sandboxes."""
import concurrent.futures
import json
import math
import os
import pathlib
import shlex
import shutil
import subprocess
import sys
import tempfile
import time


# The user manager must actually delegate the controllers, not just accept
# the scope properties. Verify the effective limits before entering bwrap.
CHECK_SCOPE = """
import os, pathlib, sys
name, cpu, memory, *command = sys.argv[1:]
group = next((line[3:] for line in pathlib.Path('/proc/self/cgroup').read_text().splitlines()
              if line.startswith('0::')), '')
path = pathlib.Path('/sys/fs/cgroup') / group.lstrip('/')
try:
    if not group or path.name != name:
        raise ValueError('scope mismatch')
    quota, period = (path/'cpu.max').read_text().split()
    if (int(quota)/int(period) > float(cpu)+0.00001
            or int((path/'memory.max').read_text()) > int(memory)
            or int((path/'memory.swap.max').read_text()) != 0):
        raise ValueError('scope limit mismatch')
except (OSError, ValueError):
    sys.exit('devbox workers: scope CPU/memory ceilings could not be verified')
os.execv(command[0], command)
"""


def source_files(data):
    root = pathlib.Path(data['workspace']).resolve()
    tracked = subprocess.check_output(
        ['git', 'ls-files', '--cached', '--recurse-submodules', '-z'], cwd=root)
    names = list(dict.fromkeys([*map(os.fsdecode, tracked.rstrip(b'\0').split(b'\0')), *data['untracked']]))
    for name in names:
        relative = pathlib.PurePosixPath(name)
        if (not relative.parts or relative.is_absolute() or '..' in relative.parts
                or not (root/relative).parent.resolve().is_relative_to(root)):
            raise ValueError('source path outside the verified workspace')
        source = root/relative
        if not source.is_symlink() and not source.is_file():
            raise ValueError('source path is not a verified file')
    return names


def source_view(data, destination):
    destination.mkdir()
    root = pathlib.Path(data['workspace'])
    files = [*data['sourceFiles'], '.devbox-run.json']
    # Reflink where supported. Never use hardlinks for the writable views.
    for start in range(0, len(files), 64):
        subprocess.run(['cp', '-p', '-P', '--parents', '--reflink=auto',
                        '--target-directory='+str(destination), '--', *files[start:start+64]],
                       cwd=root, check=True)
    return str(destination)


def run_unit(data, unit, index):
    start = time.monotonic()
    with tempfile.TemporaryDirectory(prefix='unit-', dir=os.environ['TMPDIR']) as directory:
        result = execute_unit(data, unit, index, pathlib.Path(directory))
    if os.path.lexists(directory):
        raise OSError('unit workspace cleanup readback failed')
    result['durationSec'] = time.monotonic()-start
    return result


def execute_unit(data, unit, index, work):
    control = pathlib.Path(data['control'])
    for name in ('tmp', 'home', 'cache'):
        (work/name).mkdir()
    job = data['command']
    command = job.replace('{units}', shlex.quote(unit)) if '{units}' in job else job+' '+shlex.quote(unit)
    cpu, memory = data['cpu'], data['memory']
    jobs = max(1, math.floor(cpu))
    identity = 'devbox-'+control.name+'-u'+str(index)
    source = source_view(data, work/'source') if data['isolated'] else data['source']
    args = [shutil.which('bwrap'), '--unshare-all', '--die-with-parent', '--new-session',
            '--proc', '/proc', '--dev', '/dev', '--bind', str(work), '/work',
            '--bind' if data['isolated'] else '--ro-bind', source, '/src',
            '--chdir', '/src', '--clearenv']
    for name in ('/usr', '/bin', '/lib', '/lib64', '/sbin', '/etc/ld.so.cache'):
        if pathlib.Path(name).exists():
            args.extend(['--ro-bind', name, name])
    node = pathlib.Path.home()/'.local/node'
    if node.is_dir():
        args.extend(['--ro-bind', str(node), '/opt/devbox/node'])
    if pathlib.Path(data['toolchains']).is_dir():
        args.extend(['--ro-bind', data['toolchains'], '/opt/devbox/toolchains'])
    environment = {**data['env'], 'PATH': '/opt/devbox/node/bin:/usr/local/bin:/usr/bin:/bin',
                   'HOME': '/work/home', 'TMPDIR': '/work/tmp', 'XDG_CACHE_HOME': '/work/cache',
                   'DEVBOX_RUN_DIR': '/work', 'DEVBOX_UNIT_ID': identity, 'PORT': '0',
                   'DEVBOX_CPUS': str(jobs), 'DEVBOX_CPU_QUOTA': str(cpu), 'DEVBOX_MEMORY_BYTES': str(memory),
                   'MAKEFLAGS': '-j'+str(jobs), 'CMAKE_BUILD_PARALLEL_LEVEL': str(jobs),
                   'NODE_TEST_WORKERS': str(jobs), 'VITEST_MAX_THREADS': str(jobs),
                   'JEST_WORKERS': str(jobs), 'npm_config_jobs': str(jobs),
                   'GRADLE_OPTS': (data['env'].get('GRADLE_OPTS', '')+' -Dorg.gradle.workers.max='+str(jobs)).strip(),
                   'GRADLE_USER_HOME': '/work/cache/gradle', 'npm_config_cache': '/work/cache/npm',
                   'PNPM_STORE_DIR': '/work/cache/pnpm', 'CCACHE_DIR': '/work/cache/ccache',
                   'PIP_CACHE_DIR': '/work/cache/pip', 'DEVBOX_TOOLCHAINS': '/opt/devbox/toolchains',
                   'DEVBOX_RUN_RECEIPT': '/src/.devbox-run.json'}
    if data['inputMap']:
        inputs = json.loads(pathlib.Path(data['inputMap']).read_text())
        mapped = {}
        for name, source in inputs.items():
            # Only verified, declared paths from the seed stage reach this map.
            # Resolve the host path before the sandbox eliminates host symlinks.
            target = '/inputs/'+name
            if not pathlib.Path(source).exists():
                # A planned input with no seed cannot be built into the shared
                # store by an isolated unit.
                continue
            args.extend(['--ro-bind', str(pathlib.Path(source).resolve(strict=True)), target])
            mapped[name] = target
        (work/'inputs.json').write_text(json.dumps(mapped))
        environment.update(DEVBOX_INPUTS_FILE='/work/inputs.json', DEVBOX_INPUTS_DIR='/inputs')
    for name, value in environment.items():
        args.extend(['--setenv', name, value])
    args.extend(['/bin/bash', '-c', command])
    scope = identity+'.scope'
    wrapper = [shutil.which('systemd-run'), '--user', '--scope', '--quiet', '--unit='+scope,
               '--property=CPUQuota='+str(math.floor(cpu*10000)/100)+'%',
               '--property=MemoryMax='+str(memory), '--property=MemorySwapMax=0',
               sys.executable, '-c', CHECK_SCOPE, scope, str(cpu), str(memory)]
    code = subprocess.run(wrapper+args, stdin=subprocess.DEVNULL).returncode
    return dict(unit=unit, exit=code if code >= 0 else 128-code,
                cpuQuota=cpu, memoryBytes=memory, workspace=identity)


def run_workers(data, runner=run_unit):
    control = pathlib.Path(data['control'])
    units = data['units']
    results = {}
    pending = iter(enumerate(units))
    with concurrent.futures.ThreadPoolExecutor(max_workers=data['workers']) as executor:
        active = {}

        def start_next():
            item = next(pending, None)
            if item is not None:
                index, unit = item
                active[executor.submit(runner, data, unit, index)] = index

        for _ in range(data['workers']):
            start_next()
        while active:
            done, _ = concurrent.futures.wait(active, return_when=concurrent.futures.FIRST_COMPLETED)
            for future in sorted(done, key=active.__getitem__):
                index = active.pop(future)
                try:
                    results[index] = future.result()
                except (OSError, ValueError, subprocess.CalledProcessError) as error:
                    print('devbox unit setup failed: '+str(error), file=sys.stderr, flush=True)
                    results[index] = dict(unit=units[index], exit=70, durationSec=0)
                temp = control/'units.tmp'
                temp.write_text(json.dumps(dict(run=control.name, units=list(results.values()),
                                                sourcePreparationSec=data.get('sourcePreparationSec', 0))))
                temp.replace(control/'units.json')
                start_next()
    return next((results[index]['exit'] for index in range(len(units)) if results[index]['exit']), 0)


def run(data):
    if not shutil.which('bwrap') or not shutil.which('systemd-run'):
        sys.exit('devbox workers require bubblewrap and a delegated systemd user manager')
    start = time.monotonic()
    data['sourceFiles'] = source_files(data)
    if not data['isolated']:
        data['source'] = source_view(data, pathlib.Path(os.environ['TMPDIR'])/'source')
    data['sourcePreparationSec'] = time.monotonic()-start
    sys.exit(run_workers(data))
