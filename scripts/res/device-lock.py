#!/usr/bin/env python3
"""Short, serialized updates to the caller's flock and non-secret metadata."""
import datetime
import fcntl
import json
import os
import sys

if sys.argv[1:2] in (['--help'], ['-h']):
    print('Usage: device-lock.py OPERATION GENERATION IDENTITY PID LABEL MODE GUARD_PATH  (internal helper for res device locks)')
    sys.exit(0)
operation, generation, identity, pid, label, mode, guard_path = sys.argv[1:]
pid = int(pid)
guard = os.open(guard_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
fcntl.flock(guard, fcntl.LOCK_EX)

def alive(value):
    try:
        os.kill(value, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        # A reused PID belonging to another user is still alive. Keep the row
        # and let the kernel flock decide admission; never signal that process.
        return True

def read():
    try:
        data = json.loads(os.pread(3, 65536, 0))
        if not isinstance(data, dict) or not isinstance(data.get('holders'), list):
            return {}
        return data
    except (ValueError, OSError):
        return {}

def clean(rows):
    return [row for row in rows[:64] if isinstance(row, dict)
            and isinstance(row.get('pid'), int) and row['pid'] > 0
            and isinstance(row.get('id'), str)
            and isinstance(row.get('action'), str) and len(row['action']) <= 120
            and row.get('mode') in ('passive', 'shared', 'exclusive')
            and isinstance(row.get('startedAt'), str) and len(row['startedAt']) <= 40
            and alive(row['pid'])]

def write(data):
    payload = json.dumps(data, separators=(',', ':')).encode()
    os.ftruncate(3, 0)
    os.pwrite(3, payload, 0)

def busy(data, active_only=False):
    # Emit only the metadata fields needed for a contention receipt.
    rows = clean(data.get('holders', []))
    print(json.dumps({'acquired': False, 'holders': [
        {k: row[k] for k in ('action', 'startedAt', 'mode')} for row in rows
        if not active_only or row['mode'] != 'passive']}))

data = read()
if operation in ('release', 'label'):
    rows = clean(data.get('holders', []))
    if operation == 'release':
        rows = [row for row in rows if row['id'] != identity]
    else:
        for row in rows:
            if row['id'] == identity:
                row['action'] = label
                row['startedAt'] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    data['holders'] = rows
    write(data)
    sys.exit(0)

try:
    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    if mode == 'exclusive':
        busy(data)
        sys.exit(0)
    try:
        fcntl.flock(3, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        busy(data)
        sys.exit(0)
    if data.get('leaseGeneration') != generation or len(clean(data.get('holders', []))) >= 64:
        fcntl.flock(3, fcntl.LOCK_UN)
        busy(data)
        sys.exit(0)
else:
    # Keep the previous generation field absent: older helpers do not take
    # the active flock and must not join a live group (or vice versa).
    data = {'leaseGeneration': generation, 'holders': []}
    if mode != 'exclusive':
        # Other kit admissions also hold the metadata guard, so they cannot
        # slip an exclusive lock into this conversion interval.
        try:
            fcntl.flock(3, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            busy(data)
            sys.exit(0)

# The endpoint flock enforces generation isolation. The active flock
# excludes active operations from each other and from shared diagnostic reads.
# Passive capture holds only the endpoint flock here; strict exclusivity
# still conflicts with every holder, including passive logs.
if mode in ('shared', 'mutation'):
    try:
        fcntl.flock(4, (fcntl.LOCK_SH if mode == 'shared' else fcntl.LOCK_EX) | fcntl.LOCK_NB)
    except BlockingIOError:
        fcntl.flock(3, fcntl.LOCK_UN)
        busy(data, active_only=True)
        sys.exit(0)

rows = clean(data.get('holders', []))
rows.append({'id': identity, 'pid': pid, 'action': label, 'mode': 'exclusive' if mode == 'mutation' else mode,
             'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()})
data['holders'] = rows
write(data)
print(json.dumps({'acquired': True}))
