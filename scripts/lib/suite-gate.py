"""Main-mini suite admission. POSIX locks release with the owning processes."""
import argparse
from contextlib import ExitStack
import fcntl
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

DEFAULT_LIMIT = 3


def open_lock(path):
    return os.fdopen(os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+b")


def try_lock(file):
    try:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def limit(state):
    try:
        with os.fdopen(os.open(state / "limit", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as file:
            value = file.read(16).strip()
    except FileNotFoundError:
        return DEFAULT_LIMIT
    if not value.isdigit() or not 1 <= int(value) <= 16:
        raise ValueError("invalid kit-suites/limit (expected 1..16)")
    return int(value)


def run(state, direct, parent, name, timeout, argv):
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    if state.is_symlink(): raise ValueError("kit-suites must not be a symlink")
    warned = False
    while os.getppid() == parent:
        with ExitStack() as selection:
            builds = selection.enter_context(open_lock(state / "builds-waiting.lock"))
            if try_lock(builds):
                maximum = limit(state)
                free = []
                for ordinal in range(1, maximum + 1):
                    slot = selection.enter_context(open_lock(state / f"suite-{ordinal}.lock"))
                    if try_lock(slot): free.append(slot)
                # Direct invocations yield sooner; larger selections should never start here.
                ceiling = min(maximum, 2) if direct else maximum
                if maximum - len(free) < ceiling:
                    chosen = free.pop()
                    keep = os.dup(chosen.fileno())
                    selection.close()
                    try: return supervise(keep, parent, timeout, argv)
                    finally: os.close(keep)
        if not warned:
            hint = f"; use node scripts/test/run-all.mjs --on devbox --files {name}" if direct else ""
            print(f"kit suites: waiting for main-mini admission{hint}", file=sys.stderr, flush=True)
            warned = True
        time.sleep(0.5)
    return 143


def supervise(slot, parent, timeout, argv):
    # Preserve a parent's lower priority; Darwin taskpolicy -b is not required.
    increment = max(0, 15 - os.getpriority(os.PRIO_PROCESS, 0))
    with subprocess.Popen(["/usr/bin/nice", "-n", str(increment), *argv], pass_fds=(slot,),
                          env={**os.environ, "KIT_SUITE_HELD": "1"}) as proc:
        def cancel(signum, _frame):
            if proc.poll() is None:
                proc.send_signal(signum)
                try: proc.wait(timeout=2)
                except subprocess.TimeoutExpired: proc.kill(); proc.wait()
            raise SystemExit(128 + signum)
        for signum in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM): signal.signal(signum, cancel)
        deadline = time.monotonic() + timeout if timeout else float('inf')
        while True:
            if os.getppid() != parent: cancel(signal.SIGTERM, None)
            if time.monotonic() >= deadline:
                print('kit suites: fixture timed out after admission', file=sys.stderr, flush=True)
                try: cancel(signal.SIGTERM, None)
                except SystemExit: return 124
            try:
                code = proc.wait(timeout=0.5)
                return code if code >= 0 else 128 - code
            except subprocess.TimeoutExpired:
                pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", type=Path)
    parser.add_argument("mode", choices=("managed", "direct"))
    parser.add_argument("parent", type=int)
    parser.add_argument("name")
    parser.add_argument("timeout", type=float)
    parser.add_argument("argv", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    try: sys.exit(run(args.state, args.mode == "direct", args.parent, args.name, args.timeout, args.argv))
    except (ValueError, OSError) as error:
        print(f"kit suites: {error}", file=sys.stderr)
        sys.exit(2)
