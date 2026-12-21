"""Controller-side admission and bounded input for private archive relays."""
from contextlib import contextmanager
import fcntl
import os
import select
import subprocess
import time


class RelayBusy(RuntimeError):
    pass


@contextmanager
def relay_slot(shared):
    archive = shared / 'archive'
    archive.mkdir(mode=0o700, exist_ok=True)
    if archive.is_symlink():
        raise RuntimeError('unsafe archive directory')
    fd = os.open(archive / 'relay.lock', os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RelayBusy('another archive relay owns the controller slot; retry later') from None
        yield
    finally:
        os.close(fd)


def lfs_clean(argv, blocks, *, env, timeout):
    """Feed one object's bytes straight to Git LFS, without a second stage file."""
    deadline = time.monotonic() + timeout

    def remaining():
        wait = deadline - time.monotonic()
        if wait <= 0:
            raise subprocess.TimeoutExpired('git lfs clean', timeout)
        return wait

    with subprocess.Popen(argv, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        try:
            fd = proc.stdin.fileno()
            os.set_blocking(fd, False)
            for block in blocks:
                view = memoryview(block)
                while view:
                    if not select.select([], [fd], [], remaining())[1]:
                        raise subprocess.TimeoutExpired('git lfs clean', timeout)
                    try:
                        view = view[os.write(fd, view):]
                    except BlockingIOError:
                        continue
            proc.stdin.close()
            proc.stdin = None
            pointer, _ = proc.communicate(timeout=remaining())
            if proc.returncode:
                raise RuntimeError('git lfs clean failed')
            return pointer
        finally:
            if proc.poll() is None:
                proc.kill()
