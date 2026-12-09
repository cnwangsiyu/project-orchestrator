"""Cooperative priority queue for registered device leases (no force/reclaim)."""
import argparse
import fcntl
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import uuid

PREEMPT_WAIT = 120


def read_fields(path):
    try:
        return dict(line.split("\t", 1) for line in path.read_text().splitlines() if "\t" in line)
    except FileNotFoundError:
        return {}


def alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (TypeError, ValueError, OverflowError, ProcessLookupError):
        return False
    except PermissionError:
        return True


def lease(hold):
    try: identity = hold.stat()
    except FileNotFoundError: return {}
    info = read_fields(hold / "info")
    if not info: return info
    try: info["priority"] = (hold / "priority").read_text().strip()
    except FileNotFoundError: info["priority"] = "normal"
    info["directory"] = (identity.st_dev, identity.st_ino)
    return info


def notice(hold, current, waiter):
    # Publish into the observed generation's open directory, never a later
    # lease with the same resource name. Return is independent of the queue.
    try: fd = os.open(hold, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError: return False
    temporary = ".preempt-" + uuid.uuid4().hex
    try:
        identity = os.fstat(fd)
        if current.get("directory") != (identity.st_dev, identity.st_ino): return False
        with os.fdopen(os.open("info", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)) as file:
            observed = dict(line.rstrip("\n").split("\t",1) for line in file if "\t" in line)
        stamp = {field: current.get(field) for field in ("by", "pid", "start")}
        if any(observed.get(key) != value for key, value in stamp.items()): return False
        try: os.stat("preempt.json", dir_fd=fd, follow_symlinks=False); return True
        except FileNotFoundError: pass
        with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=fd), "w") as file:
            json.dump({**stamp, "waiter": waiter, "at": time.time()}, file)
        os.replace(temporary, "preempt.json", src_dir_fd=fd, dst_dir_fd=fd)
        return True
    except FileNotFoundError:
        return False
    finally:
        try: os.unlink(temporary, dir_fd=fd)
        except FileNotFoundError: pass
        os.close(fd)


def waiters(queue):
    rows = []
    for ticket in queue.glob("waiter.*"):
        item = read_fields(ticket / "info")
        try: fresh = 0 <= int(time.time()) - int(item.get("heartbeat", "")) <= 30
        except ValueError: fresh = False
        if fresh and alive(item.get("pid")):
            rows.append((item.get("priority") != "normal", ticket, item))
    return sorted(rows)


def enqueue(queue, args):
    stamp = str(time.time_ns()) + "." + uuid.uuid4().hex
    ticket = queue / ("waiter." + stamp)
    ticket.mkdir(mode=0o700)
    heartbeat(ticket, args, stamp)
    return ticket


def heartbeat(ticket, args, stamp):
    values = dict(holder=args.by, project=args.project, task=args.task, priority=args.priority,
                  host=os.uname().nodename, pid=os.getpid(), order=stamp, heartbeat=int(time.time()),
                  since=time.strftime('%Y-%m-%d %H:%M',time.localtime(int(stamp.split('.')[0])/1e9)), resource=args.id)
    temp = ticket / ".info"
    temp.write_text("".join(f"{key}\t{value}\n" for key, value in values.items()))
    temp.replace(ticket / "info")


def take(args):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", args.id): raise ValueError("invalid device resource ID")
    wait = None if args.timeout == "-" else float(args.timeout) * 60
    if wait is not None and (not math.isfinite(wait) or not 0 <= wait <= 7200): raise ValueError("device wait must be 0..120 minutes")
    root = args.root
    queue = root / "device-waiters" / args.id
    queue.mkdir(mode=0o700, parents=True, exist_ok=True)
    hold = root / "locks" / (args.id + ".d")
    own = None
    started = time.monotonic()
    announced = False
    parent = os.getppid()
    try:
        while os.getppid() == parent:
            with os.fdopen(os.open(queue / "guard", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), "r+b") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                current = lease(hold)
                preempting = current.get("priority") == "low" and args.priority == "normal" and current.get("by") != args.by
                if preempting and wait is None: wait = PREEMPT_WAIT
                if wait is not None and own is None: own = enqueue(queue, args)
                if own is not None:
                    if not alive(args.holder_pid): raise ValueError("device waiter holder exited")
                    heartbeat(own, args, own.name.removeprefix("waiter."))
                queued = waiters(queue)
                head = queued[0] if queued else None
                if current.get("by") == args.by or (not hold.is_dir() and (head is None or head[1] == own)):
                    return subprocess.call(args.argv, env={**os.environ, "RES_DEVICE_PRIORITY_INNER": "1",
                                                          "RES_DEVICE_ORIGINAL_PID": str(args.holder_pid),
                                                          "RES_DEVICE_SELECTED_PRIORITY": args.priority})
                if preempting and notice(hold, current, args.by) and not announced:
                    print(f"res: queued behind {current.get('by', '?')} (low priority, will be preempted)", file=sys.stderr, flush=True)
                    announced = True
                if wait is None:
                    holder = current.get("by") or (head[2]["holder"] if head else "pending")
                    state = "held" if current else "reserved"
                    print(f"res: '{args.id}' is {state} by {holder}; use res wait {args.id} --timeout <minutes>; do not use the resource meanwhile", file=sys.stderr)
                    return 2
                if time.monotonic() - started >= wait:
                    print(f"res: timed out waiting for '{args.id}'; no lease was taken or reclaimed", file=sys.stderr)
                    return 2
            time.sleep(0.5)
        return 143
    finally:
        if own is not None:
            for file in (own / "info", own / ".info"): file.unlink(missing_ok=True)
            own.rmdir()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("id")
    parser.add_argument("by")
    parser.add_argument("project")
    parser.add_argument("task")
    parser.add_argument("priority", choices=("low", "normal"))
    parser.add_argument("holder_pid", type=int)
    parser.add_argument("timeout")
    parser.add_argument("argv", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    def cancelled(sig, _): raise SystemExit(128 + sig)
    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM): signal.signal(sig, cancelled)
    try: sys.exit(take(args))
    except (OSError, ValueError) as error:
        print("res: " + str(error), file=sys.stderr)
        sys.exit(2)
