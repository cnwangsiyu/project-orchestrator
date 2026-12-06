#!/usr/bin/env python3
"""Short, serialized updates to the caller's flock and non-secret metadata."""
import datetime
import fcntl
import json
import os
import sys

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
            and isinstance(row.get('action'), str) and len(row['action']) <= 80
            and row.get('mode') in ('shared', 'exclusive')
            and isinstance(row.get('startedAt'), str) and len(row['startedAt']) <= 40
            and alive(row['pid'])]

def write(data):
    payload = json.dumps(data, separators=(',', ':')).encode()
    os.ftruncate(3, 0)
    os.pwrite(3, payload, 0)

def busy(data):
    # Emit only the metadata fields needed for a contention receipt.
    rows = clean(data.get('holders', []))
    print(json.dumps({'acquired': False, 'holders': [
        {k: row[k] for k in ('action', 'startedAt', 'mode')} for row in rows]}))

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
    if data.get('generation') != generation or len(clean(data.get('holders', []))) >= 64:
        fcntl.flock(3, fcntl.LOCK_UN)
        busy(data)
        sys.exit(0)
else:
    data = {'generation': generation, 'holders': []}
    if mode == 'shared':
        # Other kit admissions also hold the metadata guard, so they cannot
        # slip an exclusive lock into this conversion interval.
        try:
            fcntl.flock(3, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            busy(data)
            sys.exit(0)

rows = clean(data.get('holders', []))
rows.append({'id': identity, 'pid': pid, 'action': label, 'mode': mode,
             'startedAt': datetime.datetime.now(datetime.timezone.utc).isoformat()})
data['holders'] = rows
write(data)
print(json.dumps({'acquired': True}))
