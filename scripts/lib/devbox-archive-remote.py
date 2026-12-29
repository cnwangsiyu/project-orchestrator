"""Bounded runner-side operations for opaque cold-archive intake."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import time

if 'slot_patch_check' not in globals():
    from devbox_slot_edit_store import slot_patch_check, slot_patch_link, slot_patch_unlink
if 'nested_usage' not in globals():
    from devbox_nested_usage import nested_usage

UUID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
EDIT = re.compile(r'slot-edits/[a-f0-9]{16}-[a-f0-9]{32}\.(?:patch|untracked\.zlist|json)')
INDEX = re.compile(r'slot-edits/[a-f0-9]{16}-[a-f0-9]{32}\.index\.patch')
RECEIPT = re.compile(r'(?:owner|group|done|usage|units|data-cleanup|scope|tmpdir)\.json')
PRIVATE_PATH = re.compile(rb'(?i)(?:^|[/ \t])(?:\.env(?:\.[^/ \t]*)?|\.git|\.gitconfig|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.ssh|\.aws|\.kube|\.claude|\.remotex|local\.properties|gradle\.properties|[^/ \t]+\.(?:pem|key|pfx|p12|keystore))(?:[ /\t\r\n]|$)')
PRIVATE_TEXT = re.compile(rb'(?i)-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:authorization\s*:\s*bearer|(?:password|passwd|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=])\s*["\']?[A-Za-z0-9_+/=-]{12,}')
GIT_PATH_HEADER = (b'diff --git ', b'+++ ', b'--- ', b'rename from ', b'rename to ', b'copy from ', b'copy to ')
GIT_QUOTED = re.compile(rb'(?<!\S)"((?:[^"\\]|\\[0-3][0-7]{2})*)"(?!\S)')
GIT_OCTAL = re.compile(rb'\\([0-3][0-7]{2})')


def safe_header(line):
    # Git quotes non-ASCII path bytes with C-style octal escapes. Screen the
    # decoded path (including escaped sensitive filenames), not the spelling.
    # Other escapes and control characters remain out of automatic intake.
    decoded = GIT_QUOTED.sub(lambda m: GIT_OCTAL.sub(lambda octal: bytes([int(octal[1], 8)]), m[1]), line.rstrip(b'\r\n'))
    return (b'\\' not in decoded and b'"' not in decoded and not re.search(rb'[\x00-\x08\x0a-\x1f\x7f]', decoded)
            and not PRIVATE_PATH.search(decoded))


def read_control(path):
    with source(path, 1024 ** 2)[0] as stream:
        return json.load(stream)


def source(path, limit=2 * 1024 ** 3):
    if path.resolve() != path or path.is_symlink():
        raise ValueError('non-canonical archive path')
    f = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
    info = os.fstat(f.fileno())
    try:
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > limit
                or (info.st_nlink != 1 and not slot_patch_link(path, info))):
            raise ValueError('unsafe archive source')
    except BaseException:
        f.close()
        raise
    return f, info


def live(row):
    pid, start = row.get('pid'), str(row.get('start', ''))
    if type(pid) is not int or pid < 1 or not start.isdecimal():
        raise ValueError('unknown process identity')
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
        return fields[0] != 'Z' and fields[19] == start
    except FileNotFoundError:
        return False


def terminal(ctl, request, *, ignore_blocked=False):
    if (ctl.is_symlink() or not UUID.fullmatch(ctl.name) or ctl.resolve() != ctl
            or (not ignore_blocked and ctl.name in request['blocked'])):
        return False
    # Retained artifact receipts are a pending consumer, even past their date.
    if any((ctl/name).exists() or (ctl/name).is_symlink() for name in ('artifact-retention.json', 'artifact-manifest.json', 'artifact-archive.tar', 'artifacts')):
        return False
    records = [read_control(ctl/name) for name in ('done.json', 'owner.json', 'group.json')]
    if records[0].get('gone') is not True or (ctl/'done.json').stat().st_mtime > request['cutoff']:
        return False
    if any(row.get('run', ctl.name if request.get('retired') else None) != ctl.name for row in records):
        return False
    return not any(live(row) for row in records[1:])


def protected_refs(runs):
    out = set()
    pattern = re.compile(rb'/runs/([a-f0-9-]{36})(?:/|["\\])')
    for ctl in runs.iterdir():
        if not UUID.fullmatch(ctl.name) or ctl.is_symlink():
            continue
        p = ctl/'inputs.json'
        if not p.exists() and not p.is_symlink():
            continue
        try:
            done = read_control(ctl/'done.json')
            if done.get('gone') is True and done.get('run') == ctl.name:
                continue
        except FileNotFoundError:
            pass
        try:
            with source(p, 1024 ** 2)[0] as f:
                out.update(m.group(1).decode() for m in pattern.finditer(f.read()))
        except FileNotFoundError:
            # An input list can disappear after the initial existence check.
            # Do not ignore a replacement, symlink, or other unreadable input.
            if p.exists() or p.is_symlink(): raise
    return out


def allowed(name):
    return name == 'output.log' or EDIT.fullmatch(name) or INDEX.fullmatch(name) or RECEIPT.fullmatch(name)


def names(ctl):
    folder = ctl/'slot-edits'
    if folder.is_symlink():
        raise ValueError('slot-edits symlink')
    top = [p.name for p in ctl.iterdir() if allowed(p.name)]
    return sorted(top + (['slot-edits/'+p.name for p in folder.iterdir() if allowed('slot-edits/'+p.name)] if folder.is_dir() else []))


def cached_held(ctl, entry, current):
    """True only when every local file still matches a recorded held run."""
    if not isinstance(entry, dict):
        return False
    held = entry.get('held')
    kept = entry.get('kept', {})
    if not isinstance(held, dict) or not held or not isinstance(kept, dict):
        return False
    expected = {**kept, **held}
    if set(current) != set(expected):
        return False
    for name in current:
        row = expected[name]
        if not isinstance(row, dict):
            return False
        try:
            st = (ctl/name).lstat()
        except OSError:
            return False
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid():
            return False
        if (str(st.st_size), str(st.st_mtime_ns), str(st.st_ino)) != (
                str(row.get('size')), str(row.get('mtime')), str(row.get('inode'))):
            return False
    return True


def digest_file(f, name):
    sha = hashlib.sha256()
    if name.endswith('.patch'):
        for line in iter(lambda: f.readline(1024 ** 2), b''):
            if (len(line) == 1024 ** 2 and not line.endswith(b'\n')) or PRIVATE_TEXT.search(line):
                raise ValueError('patch content requires individual review')
            if line.startswith(GIT_PATH_HEADER) and not safe_header(line):
                raise ValueError('patch path requires individual review')
            sha.update(line)
    elif name.endswith('.zlist'):
        data = f.read(4 * 1024 ** 2 + 1)
        if len(data) > 4 * 1024 ** 2 or data and not data.endswith(b'\0'):
            raise ValueError('unbounded or malformed untracked path list')
        if any(not p or p.startswith(b'/') or len(p) > 4096 or b'\\' in p or PRIVATE_PATH.search(p)
               or any(part in (b'', b'.', b'..') for part in p.split(b'/')) for p in data.split(b'\0')[:-1]):
            raise ValueError('untracked path requires individual review')
        sha.update(data)
    else:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            sha.update(block)
    return sha.hexdigest()


def planned_source(path, info, item):
    slot_patch_check(path, info, item['sha256'])
    # Creating or retiring another alias changes ctime, not the sealed bytes.
    return (str(info.st_ino) == item['inode'] and info.st_size == item['size']
            and (str(info.st_ctime_ns) == item['ctime'] or info.st_nlink > 1))


def describe(ctl, request):
    if not terminal(ctl, request):
        return None
    data = []
    provenance = False
    for name in names(ctl):
        if name in request.get('skip', []):
            continue
        try:
            f, st = source(ctl/name)
            with f:
                digest = digest_file(f, name)
                slot_patch_check(ctl/name, st, digest)
                if name.startswith('slot-edits/') and name.endswith('.json') and st.st_size <= 16384:
                    f.seek(0)
                    try:
                        meta = json.load(f)
                        provenance |= (isinstance(meta, dict) and meta.get('version') == 1 and meta.get('tree') == '.'
                                       and re.fullmatch(r'[0-9a-f]{40}', str(meta.get('base'))) is not None
                                       and isinstance(meta.get('origin'), str))
                    except (ValueError, TypeError):
                        pass
                if os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
                    raise ValueError('source changed')
            data.append(dict(name=name, size=st.st_size, bytes=st.st_blocks*512, sha256=digest,
                             inode=str(st.st_ino), mtime=str(st.st_mtime_ns), ctime=str(st.st_ctime_ns)))
        except (OSError, ValueError):
            data.append(dict(name=name, hold=True))
    return dict(run=ctl.name, month=time.strftime('%Y-%m', time.gmtime((ctl/'done.json').stat().st_mtime)), files=data,
                replayCandidate=provenance and 0 < sum(f['name'].endswith('.patch') for f in data) <= 2
                and not any(f.get('hold') and f['name'].endswith('.patch') for f in data)
                and sum(f.get('size', 0) for f in data if f['name'].startswith('slot-edits/')) <= 32 * 1024 ** 2)


def add_bytes(tar, name, payload):
    from io import BytesIO
    info = tarfile.TarInfo(name); info.size = len(payload); info.mode = 0o600
    tar.addfile(info, BytesIO(payload))


def bundle(ctl, request):
    if not terminal(ctl, request):
        raise ValueError('run not cold')
    with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as pack:
        if 'manifest' in request:
            add_bytes(pack, 'sha256.ndjson', request['manifest'].encode())
        for item in request['files']:
            name = item['name']
            if not allowed(name):
                raise ValueError('invalid bundle entry')
            f, st = source(ctl/name)
            with f:
                if not planned_source(ctl/name, st, item):
                    raise ValueError('source changed since screened plan')
                info = tarfile.TarInfo('payload.patch' if request.get('blob') else name)
                info.mode = 0o600; info.size = item['size']
                pack.addfile(info, f)
                if os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
                    raise ValueError('source changed during archive')


def save_pointer(ctl, request):
    # Commit the recovery pointer before the first unlink. A crashed or partial
    # retirement can be retried against the same immutable verified objects.
    pointer = ctl/'bulk-archive.json'
    record = {'run': ctl.name, 'ref': request['ref'], 'commit': request['commit'], 'object': request['object']}
    with tempfile.NamedTemporaryFile(mode='w', dir=ctl, prefix='.bulk-archive-', delete=False) as f:
        try:
            json.dump(record, f)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, pointer)
            sync_directory(ctl)
        finally:
            Path(f.name).unlink(missing_ok=True)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def retire(ctl, request):
    lock_path = ctl/'.cold-archive.lock'
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, 'rb') as lock:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.getuid():
            return []
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not terminal(ctl, request):
            return []
        removed = []
        dirty = set()
        pointed = False
        for row in request['files']:
            name = row['name']
            # Preserve small evidence/ownership metadata and run directory as a pointer.
            if not (name == 'output.log' or EDIT.fullmatch(name) or INDEX.fullmatch(name)):
                continue
            try:
                f, st = source(ctl/name)
                with f:
                    if (not planned_source(ctl/name, st, row)
                            or digest_file(f, name) != row['sha256'] or not os.path.samestat(st, (ctl/name).lstat())
                            or os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns):
                        continue
                    if not pointed:
                        save_pointer(ctl, request)
                        pointed = True
                    released = slot_patch_unlink(ctl/name, st, row['sha256'])
                    dirty.add((ctl/name).parent)
                if not (ctl/name).exists() and not (ctl/name).is_symlink():
                    removed.append({'name': name, 'bytes': released})
            except (FileNotFoundError, ValueError):
                continue
        for directory in dirty:
            sync_directory(directory)
        return removed


BROWSER_TEXT = {'.json', '.jsonl', '.ndjson', '.log', '.txt', '.md', '.csv', '.xml', '.html', '.yaml', '.yml', '.partial'}
BROWSER_MEDIA = {'.png', '.jpg', '.jpeg', '.webp', '.mp4', '.webm'}


def quarantine(root, key, blocked):
    if not UUID.fullmatch(key):
        raise ValueError('invalid browser quarantine UUID')
    record = root/'archive-quarantine'/key
    if record.resolve() != record:
        raise ValueError('non-canonical browser quarantine')
    meta = read_control(record/'source.json')
    tree = Path(meta['treeRoot'])
    workspace = Path(meta['workspace'])
    parts = workspace.parts[-4:]
    if (meta.get('version') != 1 or meta.get('id') != key or not tree.is_absolute() or tree.resolve() != tree
            or tree == Path('/') or len(parts) != 4 or parts[0] != 'wt' or not parts[2].startswith('id-')
            or workspace != tree.joinpath(*parts) or parts[1] != meta['ownerProject'] or parts[3] != meta['slot']):
        raise ValueError('invalid browser quarantine provenance')
    if meta.get('ownerRun') in blocked:
        return None
    # A staging receipt is fsynced before rename. An interrupted rename leaves
    # an empty pending entry, never a license to remove unrelated data.
    payload = tree/'archive-quarantine'/key/'payload'
    try:
        info = payload.lstat()
    except FileNotFoundError:
        if (record/'bulk-archive.json').is_file():
            return None
        raise
    if (payload.resolve() != payload or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
            or (info.st_dev, info.st_ino) != (meta['sourceDevice'], meta['sourceInode'])):
        raise ValueError('unsafe browser quarantine payload')
    return record, meta, payload


def browser_names(payload, blocked):
    names, directories = [], []
    todo = [payload]
    while todo:
        directory = todo.pop()
        for path in directory.iterdir():
            name = path.relative_to(payload).as_posix()
            st = path.lstat()
            if (st.st_uid != os.getuid() or PRIVATE_PATH.search(name.encode()) or len(name) > 512
                    or any(ord(c) < 32 or c == chr(92) for c in name)
                    or any(match.group(0) in blocked for match in UUID.finditer(name))):
                raise ValueError('browser quarantine member requires review')
            if stat.S_ISDIR(st.st_mode):
                directories.append(path)
                todo.append(path)
            elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                if path.suffix.lower() not in BROWSER_TEXT | BROWSER_MEDIA and path.name not in {'marker', 'run-marker'}:
                    raise ValueError('unknown browser evidence file type')
                names.append(name)
            else:
                raise ValueError('browser quarantine entry requires review')
            if len(names) + len(directories) > 4096:
                raise ValueError('browser quarantine entry limit exceeded')
    return sorted(names), directories


def browser_digest(f, name):
    suffix = Path(name).suffix.lower()
    sha = hashlib.sha256()
    if suffix in BROWSER_MEDIA:
        header = f.read(32)
        valid = (header.startswith(bytes.fromhex('89504e470d0a1a0a')) if suffix == '.png' else
                 header.startswith(bytes.fromhex('ffd8ff')) if suffix in ('.jpg', '.jpeg') else
                 header[:4] == b'RIFF' and header[8:12] == b'WEBP' if suffix == '.webp' else
                 header[4:8] == b'ftyp' if suffix == '.mp4' else header.startswith(bytes.fromhex('1a45dfa3')))
        if not valid:
            raise ValueError('unrecognized browser media')
        sha.update(header)
        for block in iter(lambda: f.read(1024 * 1024), b''):
            sha.update(block)
    else:
        for line in iter(lambda: f.readline(1024 ** 2), b''):
            if (len(line) == 1024 ** 2 and not line.endswith(b'\n')) or b'\0' in line or PRIVATE_TEXT.search(line):
                raise ValueError('browser quarantine content requires review')
            line.decode('utf-8')
            sha.update(line)
    return sha.hexdigest()


def browser_plan(payload, blocked):
    files = []
    names, directories = browser_names(payload, blocked)
    for name in names:
        f, st = source(payload/name)
        with f:
            digest = browser_digest(f, name)
            if os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
                raise ValueError('quarantine member changed')
        files.append(dict(name=name, sha256=digest, size=st.st_size, bytes=st.st_blocks*512,
                          inode=str(st.st_ino), ctime=str(st.st_ctime_ns)))
    return files, directories


def browser_operation(mode, root, request):
    queue = root/'archive-quarantine'
    if mode == 'quarantine-list':
        if queue.is_symlink():
            raise ValueError('quarantine queue symlink')
        keys = []
        if queue.is_dir():
            for p in queue.iterdir():
                if UUID.fullmatch(p.name) and not p.is_symlink() and not (p/'complete').is_file():
                    keys.append((p.stat().st_mtime_ns, p.name))
        return print(json.dumps([key for _stamp, key in sorted(keys)]))
    entry = quarantine(root, request['run'], request['blocked'])
    if not entry:
        return print('null')
    record, meta, payload = entry
    if mode == 'quarantine-describe':
        files, _directories = browser_plan(payload, request['blocked'])
        return print(json.dumps({'files': files, **meta, 'month': time.strftime('%Y-%m', time.gmtime(record.stat().st_mtime))}))
    if mode == 'quarantine-bundle':
        names, _dirs = browser_names(payload, request['blocked'])
        if {row['name'] for row in request['files']} != set(names):
            raise ValueError('quarantine inventory changed before packing')
        with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as pack:
            add_bytes(pack, 'sha256.ndjson', request['manifest'].encode())
            for row in request['files']:
                f, st = source(payload/row['name'])
                with f:
                    if (str(st.st_ino), str(st.st_ctime_ns), st.st_size) != (row['inode'], row['ctime'], row['size']):
                        raise ValueError('quarantine member changed before packing')
                    info = tarfile.TarInfo('evidence/'+row['name']); info.mode = 0o600; info.size = row['size']
                    pack.addfile(info, f)
                    if os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
                        raise ValueError('quarantine member changed during packing')
        return
    if mode != 'quarantine-retire':
        raise ValueError('unknown quarantine operation')
    with os.fdopen(os.open(record/'.retire.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        actual, directories = browser_plan(payload, request['blocked'])
        expected = {row['name']: row for row in request['files']}
        if any(expected.get(row['name']) != row for row in actual):
            raise ValueError('quarantine source changed since readback')
        save_pointer(record, request)
        removed = []
        for row in actual:
            path = payload/row['name']
            st = path.lstat()
            if (str(st.st_ino), str(st.st_ctime_ns)) != (row['inode'], row['ctime']):
                raise ValueError('quarantine member changed during retirement')
            path.unlink()
            sync_directory(path.parent)
            removed.append({'name': row['name'], 'bytes': row['bytes']})
        for directory in sorted(directories, key=lambda p: len(p.parts), reverse=True):
            directory.rmdir()
        payload.rmdir()
        sync_directory(payload.parent)
        with (record/'complete').open('x') as complete:
            complete.flush()
            os.fsync(complete.fileno())
        sync_directory(record)
        return print(json.dumps(removed))


def group_operation(mode, runs, request):
    if mode == 'describe-group':
        plans = []
        for run in request['ids']:
            if not UUID.fullmatch(run):
                raise ValueError('invalid grouped run UUID')
            try:
                plan = describe(runs/run, request)
            except (OSError, ValueError):
                continue
            if plan:
                plans.append(plan)
        return print(json.dumps(plans))
    if mode != 'bundle-group':
        raise ValueError('unknown grouped archive operation')
    seen = set()
    with tarfile.open(fileobj=sys.stdout.buffer, mode='w|') as pack:
        if 'manifest' in request:
            add_bytes(pack, 'sha256.ndjson', request['manifest'].encode())
        for row in request['entries']:
            run = row['run']
            if not UUID.fullmatch(run) or not terminal(runs/run, request):
                raise ValueError('grouped run became active')
            for item in row['files']:
                name = item['name']
                member = item['member']
                if not allowed(name) or member in seen or not (member == f'runs/{run}/{name}' or
                        name.endswith('.patch') and member == 'patches/'+item['sha256']+'.patch'):
                    raise ValueError('invalid grouped member')
                seen.add(member)
                f, st = source(runs/run/name)
                with f:
                    if not planned_source(runs/run/name, st, item):
                        raise ValueError('grouped source changed before packing')
                    info = tarfile.TarInfo(member); info.mode = 0o600; info.size = item['size']
                    pack.addfile(info, f)
                    if os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
                        raise ValueError('grouped source changed during packing')


def main(mode, request):
    root = Path(request['root']).resolve(strict=True); runs = root/'runs'
    if runs.is_symlink() or not runs.is_dir() or root == Path('/'):
        raise ValueError('invalid runner root')
    request['blocked'] = set(request['blocked'])
    if mode in ('list', 'retire', 'describe-group', 'bundle-group') or mode.startswith('quarantine-'):
        request['blocked'].update(protected_refs(runs))
    if mode.startswith('quarantine-'):
        return browser_operation(mode, root, request)
    if mode in ('describe-group', 'bundle-group'):
        return group_operation(mode, runs, request)
    if mode == 'list':
        rows = []
        deferred = []
        total, counted = 0, set()
        largest_first = request.get('largestFirst', False)
        explicit_after = request.get('after') is not None
        after = request.get('after') or ([-sys.maxsize, ''] if largest_first else [0, ''])
        skip = set(request.get('skipRuns', []))
        only = request.get('onlyRuns')
        only = None if only is None else set(only)
        held = request.get('held') if request.get('heldVersion') == request.get('screenVersion') else None
        earlier = 0
        for ctl in runs.iterdir():
            try:
                if not terminal(ctl, request):
                    if ctl.name in request['blocked'] and terminal(ctl, request, ignore_blocked=True):
                        if only is None or ctl.name in only:
                            deferred.append(ctl.name)
                    continue
                current = names(ctl)
                infos = [(ctl/name).lstat() for name in current if name == 'output.log' or name.endswith('.patch')]
                count = sum(st.st_blocks*512 for st in infos)
                for st in infos:
                    identity = (st.st_dev, st.st_ino)
                    if identity not in counted:
                        total += st.st_blocks*512
                        counted.add(identity)
                if only is not None and ctl.name not in only:
                    continue
                entry = held.get(ctl.name) if isinstance(held, dict) else None
                if entry is not None and cached_held(ctl, entry, current):
                    continue
                key = [-count if largest_first else int((ctl/'done.json').stat().st_mtime), ctl.name]
                if not ((ctl.name not in skip or count) and (count or not request.get('payloadFirst'))):
                    continue
                if key > after:
                    rows.append([*key, count])
                elif explicit_after:
                    earlier += 1
            except (OSError, ValueError):
                continue
        usage = os.statvfs(root)
        try:
            nested = nested_usage(root/'nested-quarantine')
        except (OSError, ValueError, KeyError):
            nested = None
        rows.sort()
        limit = request['maxRuns']
        print(json.dumps({'free': usage.f_bavail*usage.f_frsize, 'total': usage.f_blocks*usage.f_frsize,
                          'coldBytes': total, 'runs': rows[:limit], 'more': len(rows) > limit,
                          'earlier': earlier, 'deferred': deferred, 'nestedQuarantine': nested}))
        return
    run = request['run']
    if not UUID.fullmatch(run):
        raise ValueError('invalid UUID')
    ctl = runs/run
    if mode == 'describe':
        print(json.dumps(describe(ctl, request)))
    elif mode == 'bundle':
        bundle(ctl, request)
    elif mode == 'retire':
        print(json.dumps(retire(ctl, request)))
    else:
        raise ValueError('invalid archive operation')


def retire_stream():
    # Re-run the full lease/reference and inode gates for every command.
    # Keeping SSH open does not reuse the prior command's safety snapshot.
    from contextlib import redirect_stdout
    from io import StringIO
    for line in sys.stdin:
        result = StringIO()
        try:
            with redirect_stdout(result):
                main('retire', json.loads(line))
            print(result.getvalue().strip(), flush=True)
        except (OSError, TypeError, ValueError, RuntimeError):
            print('{"refused":true}', flush=True)


if __name__ == '__main__':
    try:
        if sys.argv[1] == 'retire-stream':
            retire_stream()
        else:
            main(sys.argv[1], json.load(sys.stdin))
    except (OSError, ValueError, RuntimeError) as error:
        if isinstance(error, BlockingIOError): reason = 'busy'
        elif isinstance(error, FileNotFoundError): reason = 'missing-source'
        elif isinstance(error, PermissionError): reason = 'permission'
        elif isinstance(error, OSError): reason = 'io-error'
        elif str(error) in ('run not cold', 'grouped run became active'): reason = 'source-not-cold'
        elif str(error).startswith(('source changed', 'grouped source changed')): reason = 'source-changed'
        else: reason = 'invalid-source'
        print('cold archive source operation refused: '+reason, file=sys.stderr)
        sys.exit(1)
