"""Translate the fixture's Darwin listener probe to Linux /proc readback."""
import os
from pathlib import Path
import re
import subprocess


_native_run = subprocess.run


def _listeners(port):
    inodes = set()
    for table in ('tcp', 'tcp6'):
        for line in Path('/proc/net', table).read_text().splitlines()[1:]:
            row = line.split()
            if row[3] == '0A' and int(row[1].split(':')[1], 16) == port:
                inodes.add(f'socket:[{row[9]}]')
    return inodes


def _holders(inodes):
    # Name every process that holds a socket, as lsof does.
    found, owners = set(), []
    for pid in filter(str.isdigit, os.listdir('/proc')):
        owned = set()
        try:
            for fd in Path('/proc', pid, 'fd').iterdir():
                try:
                    owned.add(os.readlink(fd))
                except FileNotFoundError:
                    pass
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
        if owned & inodes:
            owners.append(pid)
            found.update(owned & inodes)
    return found, owners


def _listener_probe(argv, *args, **kwargs):
    if not isinstance(argv, list) or not argv or argv[0] != '/usr/sbin/lsof':
        return _native_run(argv, *args, **kwargs)
    port = re.fullmatch(r'-iTCP:(\d+)', argv[3]) if len(argv) == 7 else None
    if not port or argv[1:3] != ['-nP', '-a'] or argv[4:] != ['-sTCP:LISTEN', '-t', '+w']:
        return subprocess.CompletedProcess(argv, 2, b'', b'unexpected fixture listener probe')

    # The scan of /proc takes about 0.1 s and more on a busy host. A listener that
    # closes meanwhile is gone, as lsof would say, and not an unverified one.
    inodes = _listeners(int(port[1]))
    while inodes:
        found, owners = _holders(inodes)
        if found == inodes:
            return subprocess.CompletedProcess(argv, 0, ('\n'.join(owners) + '\n').encode(), b'')
        current = _listeners(int(port[1]))
        if inodes - found <= current:
            # A listener that no readable process holds is not proof of ownership.
            return subprocess.CompletedProcess(argv, 2, b'', b'fixture listener owner unverified')
        inodes = current
    return subprocess.CompletedProcess(argv, 1, b'', b'')


subprocess.run = _listener_probe
