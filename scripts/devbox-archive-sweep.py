#!/usr/bin/env python3
"""Drain cold-archive pages and publish per-host sweep health for duty reporting."""
import contextlib
from concurrent.futures import ThreadPoolExecutor
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from lib.devbox_archive_waiters import YIELDED, browser_waiting

HOSTS = ('10.37.251.219', '10.199.23.51', '10.37.121.175')
PRESSURE = 20 * 2**30
REVISIT_CHUNK = 512
MAX_REVISIT_ROUNDS = 8
stopping = False
OUTPUT_LOCK = threading.Lock()


class YieldHost(Exception):
    pass


def check_stop():
    if stopping:
        raise KeyboardInterrupt


def emit(text, *, err=False, end='\n'):
    with OUTPUT_LOCK:
        print(text, end=end, file=sys.stderr if err else sys.stdout, flush=True)


def read_json_file(path, limit=1024 * 1024):
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                return None
            return json.load(stream)
    except (OSError, ValueError):
        return None


def free_fraction(shared, host):
    sample = read_json_file(shared/'archive'/'metrics'/(host+'.json'), 65536)
    if isinstance(sample, dict):
        free, total = sample.get('freeBytes'), sample.get('totalBytes')
        if isinstance(free, int) and isinstance(total, int) and free >= 0 and total > 0:
            return free / total
    facts = read_json_file(shared/'devbox-hosts.json')
    row = facts.get(host) if isinstance(facts, dict) else None
    if isinstance(row, dict):
        free, total = row.get('freeGiB'), row.get('totalGiB')
        if isinstance(free, (int, float)) and isinstance(total, (int, float)) and total > 0:
            return free / total
    return None


def ordered_hosts(shared):
    """Least free disk percentage first; unknown hosts keep their declared order."""
    ranked = [(free_fraction(shared, host), index, host) for index, host in enumerate(HOSTS)]
    known = sorted((row for row in ranked if row[0] is not None), key=lambda row: (row[0], row[1]))
    unknown = [row for row in ranked if row[0] is None]
    return [row[2] for row in known + unknown]


def pages(run_page):
    """Return (status, last metric); a complete zero-progress cycle is held."""
    failures = consecutive = retired = 0
    cold = None
    deferred = set()
    chunks = None
    rounds = 0
    while True:
        chunk = None
        if chunks is not None:
            chunk = chunks.pop(0)
            rc, rows = run_page(chunk)
        else:
            rc, rows = run_page()
        samples = [r['coldBytes'] for r in rows if type(r.get('coldBytes')) is int and r['coldBytes'] >= 0]
        if samples:
            cold = samples[-1]
        if rc == YIELDED:
            return 'yielded', cold
        page = next((r for r in reversed(rows) if type(r.get('endOfPageCycle')) is bool), None)
        if rc == 75:
            return ('failed' if failures else 'busy'), cold
        if rc or not page:
            failures += 1
            consecutive += 1
            if consecutive >= 3:
                return 'failed', cold
            if chunks is not None:
                chunks.insert(0, chunk)
            continue  # Grouped pages checkpoint before starting risky work.
        consecutive = 0
        failures += bool(page.get('pageFailures'))
        retired += page.get('retiredFiles', 0)
        deferred.update(run for run in (page.get('deferredRuns') or ()) if isinstance(run, str))
        if chunks is not None:
            if chunks:
                continue
            chunks = None  # One revisit round over the deferred candidates finished.
        else:
            if not page['endOfPageCycle']:
                continue
        if not cold or not retired or failures:
            return ('failed' if failures else 'held' if cold else 'ok'), cold
        # Revisit candidates skipped while another claim/ref was changing.
        retired = 0
        candidates = sorted(deferred)
        deferred = set()
        if not candidates or rounds >= MAX_REVISIT_ROUNDS:
            return 'held' if cold else 'ok', cold
        rounds += 1
        chunks = [candidates[off:off + REVISIT_CHUNK] for off in range(0, len(candidates), REVISIT_CHUNK)]


def health(status, previous, cold):
    last = previous.get('consecutiveFailures', 0)
    streak = (last + 1 if status == 'failed' else last if status in ('busy', 'yielded') else 0)
    if cold is None:
        cold = previous.get('coldBytes')
    return {'status': status, 'coldBytes': cold, 'consecutiveFailures': streak,
            'pressure': isinstance(cold, int) and cold > PRESSURE, 'repeatedFailure': streak >= 2}


def read_health(file):
    try:
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return {}
    with os.fdopen(fd) as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > 4096 or info.st_uid != os.getuid():
            raise ValueError('unsafe archive sweep status')
        return json.load(f)


def write_health(shared, host, status, cold):
    directory = shared/'archive'/'sweep-status'
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink():
        raise ValueError('unsafe archive sweep status directory')
    file = directory/(host+'.json')
    previous = read_health(file)
    if status == 'yielded' and cold is None:
        cold = read_health(shared/'archive'/'metrics'/(host+'.json')).get('coldBytes')
    row = {'host': host, **health(status, previous, cold),
           'checkedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()}
    with tempfile.NamedTemporaryFile(mode='w', dir=directory, delete=False) as out:
        try:
            json.dump(row, out)
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, file)
        finally:
            Path(out.name).unlink(missing_ok=True)
    if row['pressure'] or (status != 'yielded' and row['repeatedFailure']):
        emit(f'COLD ARCHIVE ALERT {host}: coldBytes={row["coldBytes"]}, consecutiveFailures={row["consecutiveFailures"]}',
             err=True)
    return row


def warn_quarantine(shared, host):
    use = (read_json_file(shared/'archive'/'metrics'/(host+'.json'), 65536) or {}).get('nestedQuarantine')
    if isinstance(use, dict) and use.get('overHalf'):
        emit(f'NESTED QUARANTINE ALERT {host}: {use["path"]} is over half full: {use["entries"]} of {use["entryLimit"]} entries, '
             f'{use["bytes"]/2**30:.1f} of {use["byteLimit"]/2**30:.0f} GiB; nothing there expires, so the owner must review it', err=True)


class Sweep:
    def __init__(self, shared, scratch):
        self.shared, self.scratch = shared, scratch
        self.res = str(HERE/'res'/'res')

    def bulk(self, *args, host=None, revisit=None):
        check_stop()
        if host and browser_waiting(self.shared, host):
            return YIELDED, []
        if host:
            args += ('--yield-to-browser',)
        revisit_file = None
        if revisit is not None:
            fd, revisit_file = tempfile.mkstemp(prefix='revisit-', suffix='.json', dir=self.scratch)
            with os.fdopen(fd, 'w') as out:
                json.dump(sorted(revisit), out)
            args += ('--revisit-file', revisit_file)
        try:
            with tempfile.TemporaryFile(mode='w+', dir=self.scratch, encoding='utf-8', errors='replace') as output, \
                    tempfile.TemporaryFile(mode='w+', dir=self.scratch, encoding='utf-8', errors='replace') as diagnostics, \
                    subprocess.Popen([sys.executable, str(HERE/'devbox-bulk-archive.py'), '--scratch', str(self.scratch), *args],
                                     stdout=output, stderr=diagnostics) as proc:
                deadline = time.monotonic() + 3 * 3600
                requested = timed_out = False
                try:
                    while proc.poll() is None:
                        if not requested and (stopping or time.monotonic() >= deadline):
                            timed_out = not stopping
                            if timed_out:
                                emit('archive sweep page exceeded wall bound', err=True)
                            proc.terminate()
                            requested = True
                        try:
                            proc.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            continue
                finally:
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait()
                diagnostics.seek(0)
                text = diagnostics.read()
                if text:
                    emit(text if text.endswith('\n') else text + '\n', err=True, end='')
                check_stop()
                output.seek(0)
                rows = []
                for line in output:
                    try: row = json.loads(line)
                    except ValueError: continue
                    if isinstance(row, dict):
                        rows.append(row)
                        emit(json.dumps(row))
                return (124 if timed_out else proc.returncode), rows
        finally:
            if revisit_file:
                Path(revisit_file).unlink(missing_ok=True)

    @contextlib.contextmanager
    def lease(self, host):
        check_stop()
        if browser_waiting(self.shared, host):
            raise YieldHost
        excluded = ','.join(i for i in HOSTS if i != host)
        holder = f'devbox-archive-sweep-{host}-{os.getpid()}'
        claim = subprocess.run([self.res, 'wait-pool', 'devbox-cn', '--cores', '2', '--mem-gib', '4', '--disk-gib', '0',
                                '--hard-exclude-host', excluded, '--by', holder, '--project', 'project-orchestrator',
                                '--task', 'devbox-cold-archive-sweep', '--for', f'Drain verified cold data on {host}',
                                '--pid', str(os.getpid()), '--timeout', '2'], stdout=subprocess.PIPE, text=True, timeout=145)
        slot = re.search(r'\bslot=(devbox-cn-[a-z0-9.-]+)\b', claim.stdout)
        if claim.returncode or not slot:
            check_stop()
            if browser_waiting(self.shared, host):
                raise YieldHost
            raise RuntimeError('host lease unavailable')
        try:
            check_stop()
            yield ['--slot', slot[1], '--by', holder]
        finally:
            subprocess.run([self.res, 'return', slot[1], '--by', holder], check=True, timeout=30)

    def live(self, host):
        status, cold = 'failed', None
        try:
            with self.lease(host) as args:
                status, cold = pages(lambda candidates=None: self.bulk(
                    *args, '--batch-gib', '12', '--max-runs', '512', '--cursor',
                    '--grouped', '--largest-first', '--reuse-verified-patches', '--continue-on-error',
                    '--group-gib', '1', '--pipelines', '3', host=host, revisit=candidates))
        except YieldHost:
            status = 'yielded'
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            status = 'failed'
            emit(f'archive {host} sweep failed: {type(error).__name__}', err=True)
        write_health(self.shared, host, status, cold)
        warn_quarantine(self.shared, host)
        if status == 'yielded':
            emit(f'archive {host} yielded to browser-cold waiter')
        return status != 'failed'

    def quarantine(self, host):
        with self.lease(host) as args:
            while True:
                rc, rows = self.bulk(*args, '--quarantine', '--batch-gib', '1', '--max-runs', '32', host=host)
                if rc == YIELDED:
                    raise YieldHost
                if rc:
                    return rc == 75
                if not any('quarantineArchived' in row for row in rows):
                    return True

    def mini(self):
        status, _ = pages(lambda: self.bulk('--kit-mini', '--batch-gib', '0.25', '--max-runs', '32', '--cursor'))
        return status != 'failed'


def clean_orphans(parent, now):
    # Scope to this LaunchAgent's private directories, not arbitrary /tmp trees.
    for directory in parent.glob('devbox-archive-sweep.*'):
        try:
            info = directory.lstat()
            if (re.fullmatch(r'devbox-archive-sweep\.[A-Za-z0-9_]{6,12}', directory.name)
                    and stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700
                    and info.st_mtime < now - 24 * 3600
                    and all(re.fullmatch(r'cold-batch-[a-z0-9_]{8}', member.name) and member.is_dir() and not member.is_symlink()
                            for member in directory.iterdir())):
                shutil.rmtree(directory)
        except FileNotFoundError:
            continue


def main(args):
    shared = Path(os.environ['RULES_SHARED']).resolve(strict=True)
    if args and (len(args) != 2 or args[0] != '--live-host' or args[1] not in ('219', '199', '175')):
        return 2
    fd = os.open(shared/'archive'/'sweep-controller.lock', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb'):
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0
        clean_orphans(Path(tempfile.gettempdir()), datetime.datetime.now().timestamp())
        with tempfile.TemporaryDirectory(prefix='devbox-archive-sweep.') as tmp:
            sweep = Sweep(shared, Path(tmp))
            hosts = [HOSTS[['219', '199', '175'].index(args[1])]] if args else ordered_hosts(shared)
            failed = run_lives(sweep, hosts)
            if not args:
                work = [('quarantine '+host, lambda host=host: sweep.quarantine(host)) for host in hosts]
                work.append(('Mini', sweep.mini))
                for label, action in work:
                    check_stop()
                    try:
                        if not action():
                            failed.append(label)
                    except YieldHost:
                        emit(f'archive {label} yielded to browser-cold waiter')
                    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                        failed.append(label)
                        emit(f'archive {label} sweep failed: {type(error).__name__}', err=True)
            check_stop()
            emit(f'archive sweep failed stages: {", ".join(failed) if failed else "none"}', err=True)
            return int(bool(failed))


def run_lives(sweep, hosts):
    """Drain each host under its own res lease, started least-free-first in parallel."""
    failed, interrupted = [], False
    with ThreadPoolExecutor(max_workers=len(hosts)) as pool:
        futures = [(host, pool.submit(sweep.live, host)) for host in hosts]
        for host, future in futures:
            try:
                if not future.result():
                    failed.append('live '+host)
            except KeyboardInterrupt:
                interrupted = True
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                failed.append('live '+host)
                emit(f'archive live {host} sweep failed: {type(error).__name__}', err=True)
    if interrupted or stopping:
        raise KeyboardInterrupt
    return failed


if __name__ == '__main__':
    def stop(_number, _frame):
        global stopping
        stopping = True
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    try: sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt: sys.exit(130)
