"""Read browser-cold host eligibility from res pool waiters."""
import os
import stat
import time


YIELDED = 76


def browser_waiting(shared, host):
    # The allocator applies capability, input and exclusion constraints.
    # Older waiters publish only the selected drain target.
    now = int(time.time())
    ttl = int(os.environ.get('RES_WAITER_STALE_SECONDS', '300'))
    for directory in (shared/'pool-waiters'/'devbox-cn').glob('waiter.*'):
        try:
            with os.fdopen(os.open(directory/'info', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > 1024**2:
                    continue
                raw = stream.read(info.st_size + 1)
            if not raw.endswith('\n'):
                continue
            waiter = dict(line.split('\t', 1) for line in raw.splitlines())
            eligible = waiter.get('cold_yield_hosts', waiter.get('cold_drain_host', '')).split(',')
            if (waiter.get('claim_profile') != 'browser-cold' or host not in eligible
                    or host in waiter.get('exclude_hosts', '').split(',')
                    or not 0 <= now - int(waiter.get('heartbeat', '0')) <= ttl
                    or int(waiter.get('pid', '0')) <= 0):
                continue
            if waiter.get('host') == os.uname().nodename:
                try:
                    os.kill(int(waiter['pid']), 0)
                except PermissionError:
                    pass
            return True
        except (FileNotFoundError, ProcessLookupError, ValueError, OverflowError):
            continue  # The waiter exited or res replaced its publication.
    return False
