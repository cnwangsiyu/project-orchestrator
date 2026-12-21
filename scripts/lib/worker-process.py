#!/usr/bin/env python3
"""Per-turn tool sessions. Inspect kernel identity and cwd, never argv or process env."""
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import time

DARWIN = sys.platform == 'darwin'
UID = os.getuid()
HOST = os.uname().nodename
CLAIM_ID = re.compile(r'(?:heavy-(?:build|lane)(?:-[1-9]\d*)?|devbox-cn-[\w-]+|mini2-exec-[\w-]+)\Z')


if DARWIN:
    # PROC_PIDT_BSDINFOWITHUNIQID, also used by the Mini2 runner. PPID alone
    # loses the evidence as soon as launchd adopts an orphan.
    class BSDInfo(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint32) for name in (
            'flags status xstatus pid ppid uid gid ruid rgid svuid svgid rfu'.split())]
        _fields_ += [('comm', ctypes.c_char * 16), ('name', ctypes.c_char * 32)]
        _fields_ += [(name, ctypes.c_uint32) for name in 'nfiles pgid pjobc tdev tpgid nice'.split()]
        _fields_ += [('sec', ctypes.c_uint64), ('usec', ctypes.c_uint64)]

    class ProcessInfo(ctypes.Structure):
        _fields_ = [('bsd', BSDInfo), ('uuid', ctypes.c_ubyte * 16), ('unique', ctypes.c_uint64),
                    ('parent_unique', ctypes.c_uint64), ('version', ctypes.c_int32),
                    ('parent_version', ctypes.c_int32), ('reserved', ctypes.c_uint64 * 2)]

    proc = ctypes.CDLL('/usr/lib/libproc.dylib').proc_pidinfo
    proc.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
elif sys.platform.startswith('linux'):
    TICKS = os.sysconf('SC_CLK_TCK')
    BOOT = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME)


def identity(pid):
    try:
        if DARWIN:
            row = ProcessInfo()
            if proc(pid, 18, 0, ctypes.byref(row), ctypes.sizeof(row)) != ctypes.sizeof(row):
                return None
            b = row.bsd
            if not b.sec or b.status == 5 or b.uid != UID or not row.unique:
                return None
            return dict(pid=pid, ppid=b.ppid, sid=os.getsid(pid), gen=str(row.unique), parent=str(row.parent_unique),
                        born=b.sec + b.usec / 1e6, name=b.comm.decode(errors='replace'))
        if sys.platform.startswith('linux'):
            base = Path('/proc') / str(pid)
            if base.stat().st_uid != UID:
                return None
            data = (base / 'stat').read_text(errors='replace')
            label, fields = data.rsplit(') ', 1)
            fields = fields.split()
            if fields[0] in ('Z', 'X'):
                return None
            return dict(pid=pid, ppid=int(fields[1]), sid=int(fields[3]), gen=f'{pid}:{fields[19]}', parent=None,
                        born=BOOT + int(fields[19]) / TICKS, name=label.split('(', 1)[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def same(left, right):
    return bool(left and right and left['pid'] == right['pid'] and left['gen'] == right['gen'])


def snapshot():
    if DARWIN:
        pids = subprocess.check_output(['/bin/ps', '-U', str(UID), '-o', 'pid='], text=True, timeout=3).split()
    else:
        pids = [name for name in os.listdir('/proc') if name.isdecimal()]
    return {pid: row for pid in map(int, pids) if (row := identity(pid))}


def cwd_paths(pids):
    if not DARWIN:
        result = {}
        for pid in pids:
            try:
                result[pid] = os.readlink(f'/proc/{pid}/cwd')
            except OSError:
                pass
        return result
    result = {}
    for at in range(0, len(pids), 256):
        try:
            out = subprocess.run(['/usr/sbin/lsof', '-nP', '-w', '-a', '-p', ','.join(map(str, pids[at:at+256])),
                                  '-d', 'cwd', '-F0pn'], capture_output=True, timeout=3).stdout
            pid = None
            for item in out.split(b'\0'):
                item = item.lstrip(b'\n')
                if re.fullmatch(rb'p\d+', item):
                    pid = int(item[1:])
                elif pid is not None and item.startswith(b'n/'):
                    result[pid] = os.fsdecode(item[1:])
        except (OSError, subprocess.TimeoutExpired):
            pass
    return result


def load(file):
    try:
        info = file.lstat()
        if stat.S_ISREG(info.st_mode) and info.st_uid == UID and info.st_size <= 32768:
            return json.loads(file.read_text())
    except (OSError, ValueError):
        pass
    return None


def save(file, data):
    scratch = file.with_suffix(f'.{os.getpid()}.tmp')
    fd = os.open(scratch, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(data, out)
        os.replace(scratch, file)
    finally:
        scratch.unlink(missing_ok=True)


def lineage(rows, seeds, sessions=False, seen=None):
    """PID/SID reuse cannot seed a new session. Parent generation survives adoption on macOS."""
    known = set(seen or ()) | {s['gen'] for s in seeds}
    if sessions:
        by_sid = {s['pid']: s for s in seeds if s['sid'] == s['pid']
                  and (s['pid'] not in rows or same(s, rows[s['pid']]))}
        known.update(r['gen'] for r in rows.values() if r['sid'] in by_sid and r['born'] >= by_sid[r['sid']]['born'])
    while True:
        size = len(known)
        for row in rows.values():
            parent = rows.get(row['ppid'])
            if row['parent'] in known or parent and parent['born'] <= row['born'] and parent['gen'] in known:
                known.add(row['gen'])
        if len(known) == size:
            return {p: r for p, r in rows.items() if r['gen'] in known}


def live_claims(root, rows, ids=None):
    locks = Path(root) / 'locks'
    claims = {}
    try:
        names = ids if ids is not None else [entry.name[:-2] for entry in locks.iterdir() if entry.name.endswith('.d')]
        for name in names:
            if not CLAIM_ID.fullmatch(name):
                continue
            hold = locks / (name + '.d')
            lease = load(hold / 'lease.json')
            if lease is None:
                try:
                    if (hold / 'info').stat().st_size > 32768:
                        continue
                    lease = dict(line.split('\t', 1) for line in (hold / 'info').read_text().splitlines() if '\t' in line)
                except (OSError, ValueError):
                    continue
            if not isinstance(lease, dict) or lease.get('host') != HOST:
                continue
            try:
                holder = rows[int(lease['pid'])]
                stamp = float(lease['start'])
                if holder['born'] > stamp or not same(holder, identity(holder['pid'])):
                    continue
            except (KeyError, TypeError, ValueError):
                continue
            claims[name] = (str(lease.get('generation') or stamp), holder)
    except FileNotFoundError:
        pass
    return claims


def detach(state, claim):
    if not CLAIM_ID.fullmatch(claim):
        raise ValueError('invalid res claim ID')
    rows = snapshot()
    row = rows.get(os.getppid())
    root = os.environ.get('RES_DIR') or os.environ.get('RULES_SHARED')
    active = live_claims(root, rows, [claim]).get(claim) if root else None
    if not row or not active or row['pid'] not in lineage(rows, [active[1]]):
        raise ValueError('detached watcher needs a live ancestor res claim')
    save(state / f'watch-{row["pid"]}.json', dict(row=row, claim=claim, generation=active[0], holder=active[1]))


def record_device(state, pid, lease):
    info = state.lstat()
    if not state.name.startswith('kit-worker-process-') or not stat.S_ISDIR(info.st_mode) or info.st_uid != UID or info.st_mode & 0o077:
        raise ValueError('invalid worker process scope')
    row = identity(pid)
    holder = identity(lease['pid'])
    if (not row or row['ppid'] != os.getppid() or row['sid'] != pid
            or not holder or holder['born'] >= lease['start'] + 1):
        return
    # The controller has already verified the holder, project and task. Bind
    # its host helper to both the turn and that exact device lease generation.
    file = state / f'device-{pid}-{row["gen"].replace(":", "-")}.json'
    save(file, dict(row=row, lease=lease, holder=holder))
    print(file.name)


def live_device_helpers(state, res_root, rows, family, node, task_owner):
    if not task_owner:
        return {}
    records = []
    for file in state.glob('device-*.json'):
        record = load(file)
        if not isinstance(record, dict):
            continue
        row, lease, holder = (record.get(key) for key in ('row', 'lease', 'holder'))
        if not all(isinstance(item, dict) for item in (row, lease, holder)):
            continue
        current = family.get(row.get('pid')) if type(row.get('pid')) is int else None
        owner = rows.get(holder.get('pid')) if type(holder.get('pid')) is int else None
        if (current and current['gen'] == row.get('gen') and owner and owner['gen'] == holder.get('gen')
                and isinstance(lease.get('generation'), str) and re.fullmatch('[a-f0-9]{64}', lease['generation'])):
            records.append((current, lease, owner))
    if not records:
        return {}
    try:
        helper = Path(__file__).resolve().parent.parent / 'res' / 'device-lease.mjs'
        live = json.loads(subprocess.check_output([node, str(helper), res_root],
                          input=json.dumps(dict(taskOwner=task_owner, leases=[lease for _, lease, _ in records])), text=True,
                          stderr=subprocess.DEVNULL, timeout=3.5))
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}
    seeds = [row for index, (row, _, holder) in enumerate(records)
             if index in live and same(holder, identity(holder['pid'])) and same(row, identity(row['pid']))]
    protected = lineage(rows, seeds)
    for row in seeds:
        # A capture's controller, shell and forwarding bootstrap must survive
        # too. Keep only the ancestor chain, not sibling tools in that turn.
        while (parent := rows.get(row['ppid'])) and parent['pid'] not in protected:
            if parent['born'] > row['born'] or DARWIN and row['parent'] != parent['gen']:
                break
            protected[parent['pid']] = parent
            row = parent
    return protected


def task_boundary(cwd):
    parts = Path(cwd).parts
    try:
        # Use the outer task boundary; a repo may contain its own tasks/ tree.
        i = parts.index('tasks')
        return Path(*parts[:i+2]) if i+1 < len(parts) else None
    except ValueError:
        return None


def inside(cwd, roots):
    return bool(cwd and any(Path(cwd) == root or root in Path(cwd).parents for root in roots))


def protect_bootstraps(rows, seeds, protected):
    """Keep a protected session's supervisor from forwarding signals into it."""
    for seed in seeds:
        if seed.get('exec_root'):
            continue  # An exec-in-place CLI has no forwarding bootstrap.
        family = lineage(rows, [seed], sessions=True)
        if not protected.keys() & family.keys():
            continue
        parent = rows.get(seed['ppid'])
        current = rows.get(seed['pid'])
        if parent and (seed['parent'] == parent['gen'] or not DARWIN and same(seed, current)
                       and current['ppid'] == parent['pid'] and parent['born'] <= seed['born']):
            family.update(lineage(rows, [parent]))
        protected.update(family)


def in_scope(row, started):
    # Linux reports start time rounded down to a kernel tick. Allow that
    # precision only for processes with recorded session/lineage evidence.
    return row.get('born', 0) >= started - (1 / TICKS if sys.platform.startswith('linux') else 0)


def other_turns(res_root, state):
    """Read only the public turn registry, never other processes' argv/env."""
    records = []
    seen = {str(state)}
    for file in (Path(res_root) / 'worker-process-turns').glob('*/*/*.json'):
        record = load(file)
        if not isinstance(record, dict) or record.get('reapedAt'):
            continue
        raw = record.get('state')
        if not isinstance(raw, str) or raw in seen:
            continue
        seen.add(raw)
        directory = Path(raw)
        try:
            info = directory.lstat()
            if not directory.name.startswith('kit-worker-process-') or not stat.S_ISDIR(info.st_mode) or info.st_uid != UID or info.st_mode & 0o077:
                continue
        except OSError:
            continue
        roots = [Path(root) for root in record.get('roots', []) if isinstance(root, str) and Path(root).is_absolute()]
        seeds = [load(file) for file in directory.glob('root-*.json')]
        seeds = [row for row in seeds if isinstance(row, dict) and in_scope(row, record.get('started', float('inf')))]
        records.append((roots, seeds))
    return records


def reap(state, res_root, started, roots, grace, registry_root, node, task_owner, close=True, before=None):
    # Claude Stop and TRAE's terminal turns sweep a reusable shell scope.
    # A later turn may already be admitting tools when the sweep begins.
    try:
        lock = os.open(state / 'reap.lock', os.O_RDONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    except FileNotFoundError:
        if not state.exists():
            return
        raise
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not state.exists() or (not close and (state / 'closed').exists()):
            return
        if close:
            # A bootstrap publishes before releasing its child and rechecks
            # this fence, so a late tool cannot escape a terminal census.
            (state / 'closed').touch(mode=0o600, exist_ok=True)
        reap_owned(state, res_root, started, roots, grace, registry_root, node, task_owner, before)
        if not close:
            # Do not leave empty session seeds around for a much later SID reuse.
            receipts = [(file, load(file)) for file in state.glob('root-*.json')]
            rows = snapshot()
            for file, seed in receipts:
                if eligible_seed(seed, started, before) and not lineage(rows, [seed], sessions=True):
                    file.unlink(missing_ok=True)
    finally:
        os.close(lock)


def eligible_seed(row, started, before):
    # Linux rounds process births down to the kernel tick. Do not admit a
    # possible successor root even when its birth falls just below the bound.
    precision = 1 / TICKS if sys.platform.startswith('linux') else 0
    return isinstance(row, dict) and in_scope(row, started) and (before is None or row['born'] + precision < before)


def reap_owned(state, res_root, started, roots, grace, registry_root, node, task_owner, before):
    paths = [Path(root) for root in roots if root]
    task_boundaries = {task_boundary(root) for root in paths} - {None}
    seen = set()
    term = set()
    signalled = {}
    reported = set()
    for sig in (signal.SIGTERM, signal.SIGKILL):
        rows = snapshot()
        recorded = [load(file) for file in state.glob('root-*.json')]
        seeds = [s for s in recorded if eligible_seed(s, started, before)]
        newer = [s for s in recorded if before is not None and eligible_seed(s, started, None)
                 and not eligible_seed(s, started, before)]
        family = lineage(rows, seeds, sessions=True, seen=seen)
        # Cwd is diagnostic context, never evidence of turn ownership. Orphans
        # enter the signal family only through recorded sessions or lineage.
        cwds = cwd_paths([pid for pid, row in rows.items() if row['born'] >= started])
        peers = other_turns(registry_root or res_root, state)
        peer_seeds = [seed for _, seeds in peers for seed in seeds] + newer
        peer_family = lineage(rows, peer_seeds, sessions=True)
        protect_bootstraps(rows, peer_seeds, peer_family)
        seen.update(row['gen'] for row in family.values())
        claims = live_claims(res_root, rows)
        keep = [holder for _, holder in claims.values()]
        for file in state.glob('watch-*.json'):
            watch = load(file)
            if not isinstance(watch, dict):
                continue
            live = claims.get(watch.get('claim'))
            if live and live[0] == watch.get('generation') and same(live[1], watch.get('holder')):
                keep.append(watch['row'])
        protected = lineage(rows, keep)
        protected.update(peer_family)
        # Never signal the reaper, its parents, or an observed different task.
        pid = os.getpid()
        while pid in rows and pid not in protected:
            protected[pid] = rows[pid]
            pid = rows[pid]['ppid']
        foreign = [row for pid, row in family.items() if (cwd := cwds.get(pid)) and task_boundaries
                   and (boundary := task_boundary(cwd)) and boundary not in task_boundaries]
        protected.update(lineage(rows, foreign))
        protect_bootstraps(rows, seeds, protected)
        protected.update(live_device_helpers(state, res_root, rows, family, node, task_owner))
        for pid, row in sorted(rows.items()):
            if (pid not in family and pid not in protected and row['born'] >= started
                    and inside(cwds.get(pid), paths) and row['gen'] not in reported and same(row, identity(pid))):
                print(json.dumps(dict(event='worker-process-unowned', reason='cwd-only', pid=pid,
                                      name=row['name'], cwd=cwds[pid],
                                      ageSeconds=round(time.time()-row['born'], 3))), flush=True)
                reported.add(row['gen'])
        for pid, row in sorted(family.items(), reverse=True):
            if pid in protected or not in_scope(row, started) or not same(row, identity(pid)):
                continue
            # A child can appear during the grace window. Give it TERM too.
            if sig == signal.SIGKILL and row['gen'] not in term:
                send(row, signal.SIGTERM, cwds.get(pid))
            if send(row, sig, cwds.get(pid)) and sig == signal.SIGTERM:
                term.add(row['gen'])
            signalled[pid] = row
        if sig == signal.SIGTERM and term:
            time.sleep(grace)
    # Do not durably mark a turn reaped while a signalled identity is alive.
    deadline = time.monotonic() + 1
    while any(same(row, identity(pid)) for pid, row in signalled.items()):
        if time.monotonic() >= deadline:
            raise ValueError('process cleanup readback failed')
        time.sleep(0.05)


def send(row, sig, cwd):
    try:
        if not same(row, identity(row['pid'])):
            return False
        os.kill(row['pid'], sig)
        print(json.dumps(dict(event='worker-process-reap', signal=sig.name, pid=row['pid'], name=row['name'],
                              cwd=cwd, ageSeconds=round(time.time()-row['born'], 3))), flush=True)
        return True
    except ProcessLookupError:
        return False


def record_root(state, row):
    save(state / f'root-{row["pid"]}-{row["gen"].replace(":", "-")}.json', row)


def exec_session(state, args):
    if not state.is_dir() or (state / 'closed').exists():
        return 143
    row = identity(os.getpid())
    if not row or row['sid'] != row['pid']:
        raise ValueError('expected a fresh detached CLI session')
    record_root(state, {**row, 'exec_root': True})
    if (state / 'closed').exists():
        return 143
    os.execvp(args[0], args)


def launch(state, args):
    if not state.is_dir() or (state / 'closed').exists():
        return 143
    # Hold the workload behind a pipe until the fresh session identity is durable.
    gate, release = os.pipe()
    ready, report = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(release)
        os.close(ready)
        try:
            os.setsid()
            os.write(report, b'1')
            os.close(report)
            if os.read(gate, 1) != b'1':
                os._exit(143)
            os.close(gate)
            os.environ['KIT_WORKER_SHELL_ACTIVE'] = '1'
            os.execvp(args[0], args)
        except OSError:
            os._exit(126)
    os.close(gate)
    os.close(report)
    def forward(sig, _):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            pass
    for sig in (signal.SIGINT, signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, forward)
    try:
        if select.select([ready], [], [], 3)[0] and os.read(ready, 1) == b'1':
            row = identity(pid)
            if row and row['sid'] == pid:
                try:
                    record_root(state, row)
                except OSError:
                    # Read-only sandboxes may allow exec but deny writing the
                    # receipt. Do not pretend that cwd is ownership evidence.
                    print('worker-process: tool session receipt unavailable; cleanup not verified', file=sys.stderr)
                if not (state / 'closed').exists():
                    os.write(release, b'1')
    finally:
        os.close(ready)
        os.close(release)
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status)
    return code if code >= 0 else 128 - code


if __name__ == '__main__':
    try:
        mode, raw, *args = sys.argv[1:]
        state = Path(raw)
        if mode == 'launch':
            sys.exit(launch(state, args))
        if mode == 'exec-session':
            sys.exit(exec_session(state, args))
        if mode in ('reap', 'sweep', 'sweep-until'):
            res_root, started, grace, registry_root, node, task_owner, *roots = args
            before = int(roots.pop(0)) if mode == 'sweep-until' else None
            reap(state, res_root, float(started), roots, float(grace), registry_root, node, json.loads(task_owner),
                 close=mode == 'reap', before=before)
        elif mode == 'record-device':
            record_device(state, int(args[0]), json.loads(args[1]))
        elif mode == 'detach':
            detach(state, args[0])
        else:
            raise ValueError('unknown worker process operation')
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f'worker-process {mode}: {type(error).__name__}', file=sys.stderr)
        sys.exit(1)
