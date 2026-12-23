#!/usr/bin/env python3
"""Drain cold-archive pages and publish per-host sweep health for duty reporting."""
import contextlib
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

HERE = Path(__file__).resolve().parent
HOSTS = ('10.37.251.219', '10.199.23.51', '10.37.121.175')
RETIRED = '/data00/home/wangsiyu.chris/devbox-run.old-20261118'
PRESSURE = 20 * 2**30


def pages(run_page):
    """Return (status, last metric); a complete zero-progress cycle is held."""
    failures = consecutive = retired = 0
    cold = None
    while True:
        rc, rows = run_page()
        samples = [r['coldBytes'] for r in rows if type(r.get('coldBytes')) is int and r['coldBytes'] >= 0]
        if samples:
            cold = samples[-1]
        page = next((r for r in reversed(rows) if type(r.get('endOfPageCycle')) is bool), None)
        if rc == 75:
            return ('failed' if failures else 'busy'), cold
        if rc or not page:
            failures += 1
            consecutive += 1
            if consecutive >= 3:
                return 'failed', cold
            continue  # Grouped pages checkpoint before starting risky work.
        consecutive = 0
        failures += bool(page.get('pageFailures'))
        retired += page.get('retiredFiles', 0)
        if not page['endOfPageCycle']:
            continue
        if not cold or not retired or failures:
            return ('failed' if failures else 'held' if cold else 'ok'), cold
        # Revisit candidates skipped while another claim/ref was changing.
        retired = 0


def health(status, previous, cold):
    last = previous.get('consecutiveFailures', 0)
    streak = (last + 1 if status == 'failed' else last if status == 'busy' else 0)
    if cold is None:
        cold = previous.get('coldBytes')
    return {'status': status, 'coldBytes': cold, 'consecutiveFailures': streak,
            'pressure': isinstance(cold, int) and cold > PRESSURE, 'repeatedFailure': streak >= 2}


def write_health(shared, host, status, cold):
    directory = shared/'archive'/'sweep-status'
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink():
        raise ValueError('unsafe archive sweep status directory')
    file = directory/(host+'.json')
    try:
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        previous = {}
    else:
        with os.fdopen(fd) as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 4096 or info.st_uid != os.getuid():
                raise ValueError('unsafe archive sweep status')
            previous = json.load(f)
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
    if row['pressure'] or row['repeatedFailure']:
        print(f'COLD ARCHIVE ALERT {host}: coldBytes={row["coldBytes"]}, consecutiveFailures={row["consecutiveFailures"]}',
              file=sys.stderr, flush=True)
    return row


class Sweep:
    def __init__(self, shared, scratch):
        self.shared, self.scratch = shared, scratch
        self.res = str(HERE/'res'/'res')

    def bulk(self, *args):
        with tempfile.TemporaryFile(dir=self.scratch) as output, subprocess.Popen(
                [sys.executable, str(HERE/'devbox-bulk-archive.py'), '--scratch', str(self.scratch), *args], stdout=output) as proc:
            try:
                rc = proc.wait(timeout=3 * 3600)
            except subprocess.TimeoutExpired:
                print('archive sweep page exceeded wall bound', file=sys.stderr, flush=True)
                rc = 124
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    try: proc.wait(timeout=60)
                    except subprocess.TimeoutExpired: proc.kill()
            output.seek(0)
            rows = []
            for line in output:
                try: row = json.loads(line)
                except ValueError: continue
                if isinstance(row, dict):
                    rows.append(row)
                    print(json.dumps(row), flush=True)
            return rc, rows

    @contextlib.contextmanager
    def lease(self, host):
        excluded = ','.join(i for i in HOSTS if i != host)
        holder = f'devbox-archive-sweep-{host}-{os.getpid()}'
        claim = subprocess.run([self.res, 'wait-pool', 'devbox-cn', '--cores', '2', '--mem-gib', '4', '--disk-gib', '0',
                                '--hard-exclude-host', excluded, '--by', holder, '--project', 'project-orchestrator',
                                '--task', 'devbox-cold-archive-sweep', '--for', f'Drain verified cold data on {host}',
                                '--pid', str(os.getpid()), '--timeout', '2'], stdout=subprocess.PIPE, text=True, timeout=145)
        slot = re.search(r'\bslot=(devbox-cn-[a-z0-9.-]+)\b', claim.stdout)
        if claim.returncode or not slot:
            raise RuntimeError('host lease unavailable')
        try:
            yield ['--slot', slot[1], '--by', holder]
        finally:
            subprocess.run([self.res, 'return', slot[1], '--by', holder], check=True, timeout=30)

    def live(self, host):
        status, cold = 'failed', None
        try:
            with self.lease(host) as args:
                status, cold = pages(lambda: self.bulk(*args, '--batch-gib', '12', '--max-runs', '512', '--cursor',
                                                       '--grouped', '--largest-first', '--reuse-verified-patches', '--continue-on-error',
                                                       '--group-gib', '1', '--pipelines', '3'))
        except (OSError, RuntimeError, subprocess.SubprocessError) as error:
            status = 'failed'
            print(f'archive {host} sweep failed: {type(error).__name__}', file=sys.stderr, flush=True)
        write_health(self.shared, host, status, cold)
        return status != 'failed'

    def retired(self):
        with self.lease(HOSTS[0]) as args:
            status, _ = pages(lambda: self.bulk(*args, '--root', RETIRED, '--batch-gib', '10', '--max-runs', '512',
                                                 '--cursor', '--grouped', '--continue-on-error'))
            return status != 'failed'

    def quarantine(self, host):
        with self.lease(host) as args:
            while True:
                rc, rows = self.bulk(*args, '--quarantine', '--batch-gib', '1', '--max-runs', '32')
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
            hosts = [HOSTS[['219', '199', '175'].index(args[1])]] if args else HOSTS
            work = [('live '+host, lambda host=host: sweep.live(host)) for host in hosts]
            if not args:
                work.extend(('quarantine '+host, lambda host=host: sweep.quarantine(host)) for host in HOSTS)
                work.extend([('retired .219', sweep.retired), ('Mini', sweep.mini)])
            failed = False
            for label, action in work:
                try: failed |= not action()
                except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
                    failed = True
                    print(f'archive {label} sweep failed: {type(error).__name__}', file=sys.stderr, flush=True)
            return int(failed)


if __name__ == '__main__':
    def stop(_number, _frame):
        raise KeyboardInterrupt
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    try: sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt: sys.exit(130)
