"""Translate the fixture's Darwin listener probe to Linux /proc readback."""
import os
from pathlib import Path
import re
import subprocess


_native_run = subprocess.run


def _listener_probe(argv, *args, **kwargs):
    if not isinstance(argv, list) or not argv or argv[0] != '/usr/sbin/lsof':
        return _native_run(argv, *args, **kwargs)
    port = re.fullmatch(r'-iTCP:(\d+)', argv[3]) if len(argv) == 7 else None
    if not port or argv[1:3] != ['-nP', '-a'] or argv[4:] != ['-sTCP:LISTEN', '-t', '+w']:
        return subprocess.CompletedProcess(argv, 2, b'', b'unexpected fixture listener probe')

    inodes = set()
    for table in ('tcp', 'tcp6'):
        for line in Path('/proc/net', table).read_text().splitlines()[1:]:
            row = line.split()
            if row[3] == '0A' and int(row[1].split(':')[1], 16) == int(port[1]):
                inodes.add(f'socket:[{row[9]}]')
    if not inodes:
        return subprocess.CompletedProcess(argv, 1, b'', b'')

    # Only attribute sockets to this interpreter's child processes. An
    # unmatched listener is not proof of ownership, even in the fixture.
    found, owners = set(), []
    for pid in Path(f'/proc/self/task/{os.getpid()}/children').read_text().split():
        owned = set()
        try:
            for fd in Path('/proc', pid, 'fd').iterdir():
                try:
                    owned.add(os.readlink(fd))
                except FileNotFoundError:
                    pass
        except FileNotFoundError:
            continue
        if owned & inodes:
            owners.append(pid)
            found.update(owned & inodes)
    if found != inodes:
        return subprocess.CompletedProcess(argv, 2, b'', b'fixture listener owner unverified')
    return subprocess.CompletedProcess(argv, 0, ('\n'.join(owners) + '\n').encode(), b'')


subprocess.run = _listener_probe
