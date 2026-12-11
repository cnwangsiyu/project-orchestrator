"""Run exact source units in lease-bounded Linux sandboxes."""
import concurrent.futures
import json
import math
import os
import pathlib
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time


BWRAP_VERSION = '0.13.1'
RSS_SAMPLE_SECONDS = 0.25
RSS_GRACE_SECONDS = 2


# The user manager must actually delegate the controllers, not just accept
# the scope properties. Verify the effective weight and memory limits before bwrap.
CHECK_SCOPE = """
import json, os, pathlib, sys
name, weight, memory, receipt, *command = sys.argv[1:]
group = next((line[3:] for line in pathlib.Path('/proc/self/cgroup').read_text().splitlines()
              if line.startswith('0::')), '')
mount = pathlib.Path('/sys/fs/cgroup')
path = mount / group.lstrip('/')
try:
    if not group or path.name != name:
        raise ValueError(f'expected scope {name}, process cgroup {group or "unavailable"}')
    cpu_weight = int((path/'cpu.weight').read_text())
    memory_max = int((path/'memory.max').read_text())
    swap_max = int((path/'memory.swap.max').read_text())
    if cpu_weight != int(weight) or memory_max > int(memory) or swap_max != 0:
        raise ValueError(f'expected weight={weight}, memory<={memory}, swap=0; '
                         f'read weight={cpu_weight}, memory={memory_max}, swap={swap_max}')
except (OSError, ValueError) as error:
    sys.exit('devbox workers: scope CPU weight/memory ceilings could not be verified: '+str(error))
if receipt:
    def cpu_max(group_path):
        try:
            return (group_path/'cpu.max').read_text().strip()
        except FileNotFoundError:
            return None
    try:
        quotas = []
        for parent in path.parents:
            if parent == mount:
                break
            quota = cpu_max(parent)
            if quota and quota.split()[0] != 'max':
                quotas.append(quota)
        pathlib.Path(receipt).write_text(json.dumps(dict(mode='cgroup', cpuWeight=cpu_weight,
            cpuMax=cpu_max(path), ancestorCpuQuotas=quotas, memoryMaxBytes=memory_max, memorySwapMaxBytes=swap_max)))
    except OSError as error:
        print('devbox workers: scope readback unavailable: '+str(error), file=sys.stderr, flush=True)
os.execv(command[0], command)
"""


def source_files(data):
    root = pathlib.Path(data['workspace']).resolve()
    files = {}

    def include(name, gitlink=False):
        relative = pathlib.PurePosixPath(name)
        source = root/relative
        if (not relative.parts or relative.is_absolute() or '..' in relative.parts
                or source.parent.resolve() != source.parent):
            raise ValueError('source path outside the verified workspace')
        try:
            mode = source.lstat().st_mode
        except (FileNotFoundError, NotADirectoryError):
            return
        if stat.S_ISREG(mode) or stat.S_ISLNK(mode):
            files[relative.as_posix()] = None
        elif stat.S_ISDIR(mode):
            # Git can list a gitlink even when its checkout exists, depending
            # on the slot's submodule activation settings. Use its own index.
            if gitlink and (source/'.git').exists():
                include_index(relative)
        else:
            raise ValueError('source path is not a verified file')

    def include_index(prefix):
        index = subprocess.check_output(['git', 'ls-files', '--stage', '-z'], cwd=root/prefix)
        for entry in filter(None, index.split(b'\0')):
            metadata, path = entry.split(b'\t', 1)
            include(prefix/os.fsdecode(path), gitlink=metadata.startswith(b'160000 '))

    include_index(pathlib.PurePosixPath())
    for name in data['untracked']:
        include(name)
    return list(files)


class SourceCopyError(Exception):
    pass


def source_view(data, destination):
    try:
        destination.mkdir()
        root = pathlib.Path(data['workspace'])
        files = [*data['sourceFiles'], '.devbox-run.json']
        # Reflink where supported. Never use hardlinks for the writable views.
        for start in range(0, len(files), 64):
            subprocess.run(['cp', '-p', '-P', '--parents', '--reflink=auto',
                            '--target-directory='+str(destination), '--', *files[start:start+64]],
                           cwd=root, check=True)
    except (OSError, subprocess.CalledProcessError) as error:
        raise SourceCopyError from error
    return str(destination)


def unit_command(command, unit):
    return command.replace('{units}', shlex.quote(unit)) if '{units}' in command else command+' '+shlex.quote(unit)


def write_receipt(data, results):
    control = pathlib.Path(data['control'])
    temp = control/'units.tmp'
    temp.write_text(json.dumps(dict(run=control.name, units=list(results),
                                    execution=data.get('execution'),
                                    sourcePreparationSec=data.get('sourcePreparationSec', 0))))
    temp.replace(control/'units.json')


def run_serial(data, results=None):
    results = {} if results is None else results
    for index, unit in enumerate(data['units']):
        if index in results:
            continue
        start = time.monotonic()
        with subprocess.Popen(['bash', '-c', unit_command(data['command'], unit)],
                              stdin=subprocess.DEVNULL) as process:
            _, status, usage = os.wait4(process.pid, 0)
            process.returncode = os.waitstatus_to_exitcode(status)
        elapsed = time.monotonic()-start
        code = process.returncode
        results[index] = dict(unit=unit, exit=code if code >= 0 else 128-code, durationSec=elapsed,
                              cpuCores=(usage.ru_utime+usage.ru_stime)/elapsed,
                              peakRssBytes=usage.ru_maxrss * (1 if sys.platform == 'darwin' else 1024))
        write_receipt(data, results.values())
    return next((results[index]['exit'] for index in range(len(data['units'])) if results[index]['exit']), 0)


def serial_fallback(data, reason, results=None):
    if results:
        data['execution'].update(mode='mixed', serialWidth=1, reason=reason)
    else:
        data['execution'] = dict(mode='serial', width=1, reason=reason)
    print('devbox workers: using serial execution for remaining units ('+reason+')', file=sys.stderr, flush=True)
    write_receipt(data, results.values() if results else [])
    return run_serial(data, results)


def cpu_weight(cpu):
    # One reserved core has systemd's default weight. Reservations determine
    # proportional sharing under contention; idle cores remain available.
    return min(10000, max(1, math.floor(cpu*100)))


def scope_command(scope, cpu, memory, receipt=''):
    weight = cpu_weight(cpu)
    return [shutil.which('systemd-run'), '--user', '--scope', '--quiet', '--unit='+scope,
            '--property=CPUWeight='+str(weight),
            '--property=MemoryMax='+str(memory), '--property=MemorySwapMax=0',
            sys.executable, '-c', CHECK_SCOPE, scope, str(weight), str(memory), str(receipt)]


def find_bwrap(toolchains):
    pinned = pathlib.Path(toolchains)/('bubblewrap-'+BWRAP_VERSION)/'bin/bwrap'
    try:
        metadata = pinned.lstat()
        if (stat.S_ISREG(metadata.st_mode) and metadata.st_uid == os.getuid()
                and not metadata.st_mode & (stat.S_ISUID | stat.S_ISGID)
                and os.access(pinned, os.X_OK)):
            return str(pinned)
    except FileNotFoundError:
        pass
    return shutil.which('bwrap')


def sandbox_command(bwrap):
    args = [bwrap, '--unshare-all', '--die-with-parent', '--new-session',
            '--proc', '/proc', '--dev', '/dev']
    for name in ('/usr', '/bin', '/lib', '/lib64', '/sbin', '/etc/ld.so.cache'):
        if pathlib.Path(name).exists():
            args.extend(['--ro-bind', name, name])
    return args


def probe(command):
    try:
        return subprocess.run(command, stdin=subprocess.DEVNULL, timeout=10).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def soft_affinities(allowed, width):
    # Every unit can use the host's entire allowed set. Admission reservations
    # must not turn into a runtime CPU ceiling in the soft fallback either.
    return [','.join(map(str, allowed))] * width


def worker_capabilities(data):
    bwrap = find_bwrap(data['toolchains'])
    if not bwrap:
        return 'bubblewrap-missing'
    command = sandbox_command(bwrap) + ['--clearenv', '/bin/true']
    data['bwrap'] = bwrap
    if not probe(command):
        return 'bubblewrap-probe-failed'
    scope = 'devbox-'+pathlib.Path(data['control']).name+'-probe.scope'
    if pathlib.Path('/sys/fs/cgroup/cgroup.controllers').is_file() and shutil.which('systemd-run'):
        if probe(scope_command(scope, data['cpu'], data['memory']) + command):
            data['limits'] = 'cgroup'
            return None
    affinity = sorted(os.sched_getaffinity(0))
    taskset, nice = shutil.which('taskset'), shutil.which('nice')
    if (not affinity or not taskset or not nice
            or not pathlib.Path('/proc/thread-self/children').is_file()):
        return 'soft-limits-unavailable'
    data['affinities'] = soft_affinities(affinity, data['workers'])
    data['softPrefix'] = [nice, '-n', '5', taskset, '-c']
    if not probe(data['softPrefix'] + [data['affinities'][0]] + command):
        return 'soft-limits-probe-failed'
    data['limits'] = 'soft'
    return None


def process_tree_usage(root, proc=pathlib.Path('/proc')):
    """Sample RSS and CPU time across children forked by any thread."""
    pending = [(root, None)]
    seen = set()
    pages = 0
    ticks = 0
    while pending:
        pid, parent = pending.pop()
        if pid in seen:
            continue
        directory = proc/str(pid)
        try:
            fields = (directory/'stat').read_text(errors='replace').rsplit(')', 1)[1].split()
            if parent is not None and int(fields[1]) != parent:
                continue
            seen.add(pid)
            pages += int(fields[21])
            # Include reaped children whose CPU time is now on this process.
            ticks += sum(map(int, fields[11:15]))
            for thread in (directory/'task').iterdir():
                try:
                    pending.extend((int(child), pid) for child in (thread/'children').read_text().split())
                except (FileNotFoundError, ProcessLookupError):
                    continue
        except (FileNotFoundError, ProcessLookupError):
            continue
    return pages * os.sysconf('SC_PAGE_SIZE'), ticks / os.sysconf('SC_CLK_TCK')


def run_soft(command, memory, sample_seconds=RSS_SAMPLE_SECONDS, grace_seconds=RSS_GRACE_SECONDS):
    started = time.monotonic()
    over_since = None
    peak_rss = 0
    cpu_seconds = 0
    failure = {}
    with subprocess.Popen(command, stdin=subprocess.DEVNULL) as process:
        try:
            while True:
                pid, status, usage = os.wait4(process.pid, os.WNOHANG)
                if pid:
                    process.returncode = os.waitstatus_to_exitcode(status)
                    break
                rss, elapsed_cpu = process_tree_usage(process.pid)
                peak_rss = max(peak_rss, rss)
                cpu_seconds = max(cpu_seconds, elapsed_cpu)
                now = time.monotonic()
                if rss <= memory:
                    over_since = None
                elif over_since is None:
                    over_since = now
                elif now-over_since >= grace_seconds:
                    # Killing our direct child makes --die-with-parent take
                    # down the PID namespace init and all its descendants.
                    try:
                        os.kill(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    _, status, usage = os.wait4(process.pid, 0)
                    process.returncode = os.waitstatus_to_exitcode(status)
                    if process.returncode == -signal.SIGKILL:
                        failure = dict(resourceFailure='memory', memoryGraceSec=grace_seconds)
                    break
                time.sleep(sample_seconds)
        finally:
            if process.returncode is None:
                process.kill()
    cpu_seconds = max(cpu_seconds, usage.ru_utime+usage.ru_stime)
    return process.returncode, dict(peakRssBytes=max(peak_rss, usage.ru_maxrss*1024),
                                    cpuCores=cpu_seconds/(time.monotonic()-started),
                                    **failure)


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
    command = unit_command(data['command'], unit)
    cpu, memory = data['cpu'], data['memory']
    jobs = max(1, math.floor(cpu))
    identity = 'devbox-'+control.name+'-u'+str(index)
    source = source_view(data, work/'source') if data['isolated'] else data['source']
    args = sandbox_command(data['bwrap']) + ['--bind', str(work), '/work',
            '--bind' if data['isolated'] else '--ro-bind', source, '/src',
            '--chdir', '/src', '--clearenv']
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
    limits = data['limits']
    metrics = {}
    if limits == 'soft':
        affinity = data['softAffinity']
        code, metrics = run_soft(data['softPrefix'] + [affinity] + args, memory)
        metrics['cpuAffinity'] = affinity
    else:
        receipt = control/('scope-u'+str(index)+'.json')
        code = subprocess.run(scope_command(scope, cpu, memory, receipt)+args, stdin=subprocess.DEVNULL).returncode
        if receipt.exists():
            metrics['runtimeResources'] = json.loads(receipt.read_text())
    return dict(unit=unit, exit=code if code >= 0 else 128-code,
                cpuQuota=cpu, memoryBytes=memory, workspace=identity, limits=limits, **metrics)


def run_workers(data, runner=run_unit):
    units = data['units']
    results = {}
    copy_failed = False
    pending = iter(enumerate(units))
    with concurrent.futures.ThreadPoolExecutor(max_workers=data['workers']) as executor:
        active = {}

        def start_next(lane):
            item = next(pending, None)
            if item is not None:
                index, unit = item
                unit_data = data
                if data.get('limits') == 'soft':
                    unit_data = {**data, 'softAffinity': data['affinities'][lane]}
                active[executor.submit(runner, unit_data, unit, index)] = (index, lane)

        for lane in range(data['workers']):
            start_next(lane)
        while active:
            done, _ = concurrent.futures.wait(active, return_when=concurrent.futures.FIRST_COMPLETED)
            lanes = []
            for future in sorted(done, key=active.__getitem__):
                index, lane = active.pop(future)
                lanes.append(lane)
                try:
                    results[index] = future.result()
                except SourceCopyError:
                    # This unit has not started. Drain work already submitted
                    # before retrying only units without a result.
                    copy_failed = True
                except (OSError, ValueError, subprocess.CalledProcessError) as error:
                    print('devbox unit setup failed: '+str(error), file=sys.stderr, flush=True)
                    results[index] = dict(unit=units[index], exit=70, durationSec=0)
                    if 'limits' in data:
                        results[index]['limits'] = data['limits']
                write_receipt(data, results.values())
            if not copy_failed:
                for lane in lanes:
                    start_next(lane)
    if copy_failed:
        return serial_fallback(data, 'source-copy-failed', results)
    return next((results[index]['exit'] for index in range(len(units)) if results[index]['exit']), 0)


def run(data):
    reason = data.get('serialReason') or worker_capabilities(data)
    if reason:
        sys.exit(serial_fallback(data, reason))
    start = time.monotonic()
    try:
        data['sourceFiles'] = source_files(data)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError):
        sys.exit(serial_fallback(data, 'source-discovery-failed'))
    try:
        if not data['isolated']:
            data['source'] = source_view(data, pathlib.Path(os.environ['TMPDIR'])/'source')
    except SourceCopyError:
        sys.exit(serial_fallback(data, 'source-copy-failed'))
    data['sourcePreparationSec'] = time.monotonic()-start
    data['execution'] = dict(mode='sandboxed', width=data['workers'], limits=data['limits'])
    sys.exit(run_workers(data))
