#!/usr/bin/env python3
"""Off-root snapshot host worker and streaming tar verifier."""
import ctypes
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import select
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile

MIB = 2 ** 20
PART = 512 * MIB
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
PRIVATE = re.compile(r'(?:^|/)(?:\.git|\.ssh|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker|\.aws|\.kube|\.android|\.config|\.bytedcli|\.remoteX|\.claude|\.env(?:\.[^/]*)?|local\.properties|gradle\.properties|settings\.xml|credentials?[^/]*|id_(?:rsa|ed25519|ecdsa)[^/]*|cookies?[^/]*|login[ _-]?data[^/]*|session(?:s|store)?\.(?:json|sqlite)|(?:browser|chrome|chromium)[_-]?(?:profile|user[_-]?data)[^/]*|User Data|Local State|Web Data|Profiles?|keyrings?|auth\.json)(?:/|$)|\.(?:key|pem|p12|pfx|jks|keystore|keychain(?:-db)?|keytab|kdbx|cred|mobileprovision)$', re.I)
MARKERS = re.compile(rb'-----BEGIN[^\r\n]{0,120}(?:PRIVATE KEY|PGP MESSAGE)|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:eyJ[A-Za-z0-9_-]{4,2048}\.){2}[A-Za-z0-9_-]{8,}|(?:https?|ssh)://[^\s/@:]{1,300}:[^\s/@]{1,300}@|(?:["\']?(?:authorization|cookie|password|passwd|(?:access|refresh|session|api|auth|id|sso)[_. -]?(?:key|token)|client[_. -]?secret)["\']?\s{0,100}[:=]\s{0,100}["\']?[^\s\x00"\',;{}\[\]])', re.I)
CONTAINER = re.compile(r'\.(?:bz2|zst|xz|7z|rar|iso|dmg|db|sqlite3?|tar|gz|tgz|zip|apk|ipa|aab|jar|aar|whl|pack|idx)$', re.I)
REGULAR_BINARY = (b'\x7fELF', b'!<arch>\n', b'\x00asm', b'\xca\xfe\xba\xbe', b'\x89PNG\r\n\x1a\n', b'\xff\xd8\xff', b'GIF8', b'\xfe\xed\xfa\xcf', b'\xcf\xfa\xed\xfe')


class Refused(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def safe_name(name):
    return isinstance(name, str) and 0 < len(name) <= 4096 and all(x not in ('', '.', '..') for x in name.split('/')) and not any(ord(c) < 32 or 0x7f <= ord(c) < 0xa0 or 0xd800 <= ord(c) <= 0xdfff or c == '\\' for c in name)


def protected_name(name):
    return (PRIVATE.search(name) or MARKERS.search(os.fsencode(name)) or
            re.search(r'(?:^|/)(?:\.chromium|\.cache/google-chrome|storage[-_]?state\.json|chrome-user-data[^/]*)(?:/|$)', name, re.I))


def overlap(a, b):
    return a == b or a in b.parents or b in a.parents


def under(child, parent):
    return child == parent or parent in child.parents


def mount_table():
    def unescape(value):
        return Path(re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), value))
    with open('/proc/self/mountinfo') as stream:
        return sorted(((unescape(r[4]), r[2], unescape(r[3])) for r in map(str.split, stream)), key=lambda x: len(x[0].parts), reverse=True)


def physical(path, mounts):
    for dest, dev, root in mounts:
        if under(path, dest):
            return dev, root / path.relative_to(dest)
    raise ValueError('unable to identify source filesystem')


def boundary(request):
    require(Path('/proc/self/fd').is_dir() and os.getuid() != 0, 'off-root ingest requires an unprivileged Linux SSH user')
    literal = request['source']
    require(literal.startswith(('/', '~/')) and safe_name(literal.removeprefix('~/').lstrip('/')), 'use an explicit canonical absolute or ~/ path')
    home = Path.home().resolve(strict=True)
    # Some devboxes expose an alias as $HOME. Resolve that trusted prefix
    # only; never follow a symlink in the caller's remaining source path.
    source = home / literal[2:] if literal.startswith('~/') else Path(literal)
    require(source.is_dir() and source == source.resolve() and not protected_name(str(source)), 'source is missing, noncanonical, or protected')
    require(source not in {home, home / '.cache', Path('/')} and not any(under(source, Path(p)) for p in ('/proc', '/sys', '/dev')), 'broad or system source is not allowed')
    st = source.lstat()
    require(st.st_uid == os.getuid(), 'source is not owned by SSH user')
    roots = [Path(r).resolve() for r in request['roots']]
    require(roots and all(r.is_absolute() for r in roots), 'runner boundary is missing')
    mounts = mount_table()
    require(not any(under(m, source) for m, _, _ in mounts), 'source is or contains a mountpoint')
    dev, location = physical(source, mounts)
    for root in roots:
        require(not overlap(source, root), 'source overlaps a runner root')
        for system_path in [root, *(m for m, _, _ in mounts if under(m, root))]:
            other_dev, other_location = physical(system_path, mounts)
            require(dev != other_dev or not overlap(location, other_location), 'source aliases runner storage')
    return source, st


def process_entries():
    return Path('/proc').iterdir()


def idle(source):
    # Check all accessible references without reading command lines or environments.
    # SSH session helpers can be nondumpable even to the SSH user.
    uncheckable = set()
    for proc in process_entries():
        if not proc.name.isdigit() or int(proc.name) == os.getpid():
            continue
        try:
            same_user = proc.stat().st_uid == os.getuid()
            try:
                fd_paths = list((proc / 'fd').iterdir())
            except PermissionError:
                if same_user:
                    uncheckable.add(int(proc.name))
                fd_paths = []
            for fd in [proc / 'cwd', *fd_paths]:
                try:
                    dest = os.readlink(fd).removesuffix(' (deleted)')
                except (FileNotFoundError, ProcessLookupError):
                    continue
                except PermissionError:
                    if same_user:
                        uncheckable.add(int(proc.name))
                    continue
                if dest.startswith('/'):
                    require(not under(Path(dest), source), f'source in use by PID {proc.name}')
        except (FileNotFoundError, ProcessLookupError):
            continue
    return uncheckable


def pin(st):
    return [st.st_dev, st.st_ino, st.st_uid, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_nlink]


def identity(st):
    return pin(st)[:3]


def digest(f):
    h = hashlib.sha256()
    while data := f.read(MIB):
        h.update(data)
    return h.hexdigest()


class Hold(Exception):
    pass


class Screen:
    def __init__(self, scratch, roots, progress):
        self.scratch = scratch
        self.progress = progress
        self.proc = None
        existing = [Path(r) / 'shared/toolchains/node/bin/node' for r in roots]
        self.node = next((str(p) for p in existing if p.is_file() and os.access(p, os.X_OK)), None) or shutil.which('node')
        require(self.node, 'no existing Node runtime for credential screen')

    def close(self):
        if self.proc is not None:
            self.proc.stdin.close()
            if self.proc.poll() is None:
                self.proc.terminate()
            self.proc.wait(timeout=10)
            self.proc.stdout.close()
            self.proc = None

    def text(self, name, data):
        if self.proc is None:
            self.proc = subprocess.Popen([self.node, str(Path(__file__).with_name('devbox-offroot-screen.mjs'))],
                                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            self.proc.stdin.write(json.dumps({'name': name, 'size': len(data)}).encode() + b'\n' + data)
            self.proc.stdin.flush()
            if not select.select([self.proc.stdout], [], [], 10)[0]:
                raise Hold('screen-timeout')
            result = self.proc.stdout.readline(10)
            if result == b'hold\n':
                raise Hold('protected-content')
            if result != b'ok\n':
                raise Hold('screen-unavailable')
        except (BrokenPipeError, Hold) as err:
            self.close()
            raise Hold(str(err) if isinstance(err, Hold) else 'screen-unavailable') from None

    def room(self, size):
        disk = os.statvfs(self.scratch)
        if size + 2 * 2**30 > disk.f_bavail * disk.f_frsize:
            raise Hold('spool-space')

    def screened(self, name, src, size, spool, depth=0, budget=None):
        if spool is not None and size > 8 * MIB:
            self.room(size)
        if budget is None:
            budget = [4 * 2 ** 30]
        first = src.read(512)
        src.seek(0)
        zipped = first.startswith((b'PK\x03\x04', b'PK\x05\x06'))
        gz = first.startswith(b'\x1f\x8b')
        tarred = first[257:262] == b'ustar'
        if first.startswith((b'SQLite', b'\x28\xb5\x2f\xfd', b'7z\xbc\xaf', b'Rar!', b'BZh', b'\xfd7zXZ', b'PACK')) or CONTAINER.search(name) and not (zipped or gz or tarred):
            raise Hold('opaque-container')
        if zipped or gz or tarred:
            if depth >= 2:
                raise Hold('container-depth')
            self.container(name, src, zipped, gz, depth, budget)
            src.seek(0)
        opaque = b'\0' in first
        if opaque and not (zipped or gz or tarred or first.startswith(REGULAR_BINARY)):
            raise Hold('opaque-binary')
        prev = b''
        sha = hashlib.sha256()
        remaining = size
        while remaining:
            data = src.read(min(240 * 1024, remaining))
            require(data, 'source truncated during capture')
            remaining -= len(data)
            self.progress.scanned += len(data)
            self.progress.log()
            window = prev + data
            if MARKERS.search(window):
                raise Hold('protected-content')
            if not (opaque or zipped or gz or tarred):
                self.text(name, window)
            prev = window[-16384:]
            sha.update(data)
            if spool is not None:
                spool.write(data)
        if src.read(1):
            raise ValueError('source grew during capture')
        return sha.hexdigest()

    def container(self, name, src, zipped, gz, depth, budget):
        def member(label, f, size):
            if not safe_name(label) or protected_name(label):
                raise Hold('protected-container-path')
            budget[0] -= size
            if budget[0] < 0:
                raise Hold('container-budget')
            # Compressed entries may not be seekable; use one bounded spool.
            self.room(size)
            with tempfile.TemporaryFile(dir=self.scratch) as data:
                remaining = size
                while remaining:
                    chunk = f.read(min(MIB, remaining))
                    if not chunk:
                        raise Hold('invalid-container')
                    remaining -= len(chunk)
                    data.write(chunk)
                if f.read(1):
                    raise Hold('invalid-container')
                data.seek(0)
                self.screened(label, data, size, None, depth + 1, budget)
        try:
            if zipped:
                with zipfile.ZipFile(src) as z:
                    if len(z.infolist()) > 100000:
                        raise Hold('container-budget')
                    if z.comment and (MARKERS.search(z.comment) or self.text('archive-comment.txt', z.comment)):
                        raise Hold('protected-content')
                    for item in z.infolist():
                        if not safe_name(item.filename.rstrip('/')) or protected_name(item.filename) or item.flag_bits & 1 or stat.S_ISLNK(item.external_attr >> 16):
                            raise Hold('protected-container-path')
                        if not item.is_dir():
                            with z.open(item) as f:
                                member(item.filename, f, item.file_size)
            elif gz:
                with gzip.GzipFile(fileobj=src) as f, tempfile.TemporaryFile(dir=self.scratch) as data:
                    size = 0
                    while chunk := f.read(MIB):
                        size += len(chunk)
                        budget[0] -= len(chunk)
                        if budget[0] < 0:
                            raise Hold('container-budget')
                        data.write(chunk)
                    data.seek(0)
                    inner = name[:-4] + '.tar' if name.endswith('.tgz') else str(PurePosixPath(name).with_suffix(''))
                    self.screened(inner, data, size, None, depth + 1, budget)
            else:
                with tarfile.open(fileobj=src, mode='r|') as archive:
                    for i, item in enumerate(archive):
                        if i >= 100000:
                            raise Hold('container-budget')
                        if not safe_name(item.name) or protected_name(item.name) or not (item.isdir() or item.isreg()) or item.sparse:
                            raise Hold('protected-container-path')
                        if item.isreg():
                            with archive.extractfile(item) as f:
                                member(item.name, f, item.size)
        except (OSError, EOFError, RuntimeError, tarfile.TarError, zipfile.BadZipFile, NotImplementedError):
            raise Hold('invalid-or-unreadable-container') from None


def profile(fd):
    return not absent('Local State', fd) or (not absent('Preferences', fd) and
            (not absent('Network', fd) or not absent('Cookies', fd)))


class Progress:
    def __init__(self, chunk):
        self.chunk = chunk
        self.start = self.last = time.monotonic()
        self.scanned = self.captured = self.files = self.held = 0

    def log(self, state='running'):
        now = time.monotonic()
        if state == 'running' and now - self.last < 5:
            return
        elapsed = max(0.001, now - self.start)
        print(f'capture chunk={self.chunk} state={state} scannedBytes={self.scanned} '
              f'capturedBytes={self.captured} capturedFiles={self.files} heldFiles={self.held} '
              f'elapsedSeconds={elapsed:.3f} captureMiBPerSec={self.captured / MIB / elapsed:.2f}',
              file=sys.stderr, flush=True)
        self.last = now


def inventory(source, root):
    # Metadata only: never enumerate protected subtrees or open their files.
    candidates, held = [], []

    def walk(fd, prefix):
        if profile(fd):
            held.append({'path': prefix or '.', 'reason': 'protected-profile'})
            return
        directory = pin(os.fstat(fd))
        for leaf in sorted(os.listdir(fd)):
            name = f'{prefix}/{leaf}' if prefix else leaf
            st = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
            require(st.st_uid == os.getuid() and st.st_dev == root.st_dev, 'non-owned or separate-filesystem member')
            if not safe_name(name) or protected_name(name):
                held.append({'path': name, 'reason': 'protected-path'})
            elif stat.S_ISDIR(st.st_mode):
                child = os.open(leaf, DIR, dir_fd=fd)
                try:
                    require(pin(os.fstat(child)) == pin(st), 'source directory changed')
                    walk(child, name)
                finally:
                    os.close(child)
            elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
                candidates.append({'path': name, 'pin': pin(st)})
            else:
                held.append({'path': name, 'reason': 'unsupported-link-or-special-file'})
        require(pin(os.fstat(fd)) == directory, 'source directory changed during inventory')

    fd = os.open(source, DIR)
    try:
        require(pin(os.fstat(fd)) == pin(root), 'source root changed')
        walk(fd, '')
    finally:
        os.close(fd)
    return dict(source=str(source), root=identity(root), candidates=candidates, held=held)


def scan(request, scratch):
    source, root = boundary(request)
    idle(source)
    plan = inventory(source, root)
    idle(source)
    with (scratch / 'inventory.json').open('w') as f:
        json.dump(plan, f, ensure_ascii=True, separators=(',', ':'))


def snapshot(request, scratch):
    source, root = boundary(request)
    unchecked = idle(source)
    if 'inventorySha256' in request:
        with (scratch / 'inventory.json').open('rb') as f:
            require(digest(f) == request['inventorySha256'], 'capture inventory changed')
            f.seek(0)
            plan = json.load(f)
        require(plan['source'] == str(source) and plan['root'] == identity(root), 'source root changed')
        lo, hi = request['range']
        require(0 <= lo < hi <= len(plan['candidates']), 'invalid capture range')
        rows, held = plan['candidates'][lo:hi], []
    else:
        plan = inventory(source, root)
        rows, held = plan['candidates'], plan['held']
    progress = Progress(request.get('chunk', 'all'))
    progress.log('start')
    scanner = Screen(scratch, request['roots'], progress)
    members, pins = [], []
    fd = os.open(source, DIR)
    try:
        require(identity(os.fstat(fd)) == identity(root), 'source root changed')
        with subprocess.Popen(['zstd', '-q', '-1', '-T2', '-c'], stdin=subprocess.PIPE) as zstd:
            try:
                with tarfile.open(fileobj=zstd.stdin, mode='w|', format=tarfile.PAX_FORMAT) as tar:
                    for row in rows:
                        name, expected = row['path'], row['pin']
                        require(safe_name(name) and not protected_name(name), 'invalid capture member')
                        pfd = parent_fd(fd, name, screen_profiles=True)
                        try:
                            leaf = name.rsplit('/', 1)[-1]
                            # The tar reads the screened copy, never the live inode a second time.
                            with os.fdopen(os.open(leaf, FILE, dir_fd=pfd), 'rb') as f, tempfile.SpooledTemporaryFile(max_size=8 * MIB, dir=scratch) as copy:
                                st = os.fstat(f.fileno())
                                require(pin(st) == expected and stat.S_ISREG(st.st_mode) and st.st_nlink == 1, 'source member changed')
                                sha = scanner.screened(name, f, st.st_size, copy)
                                require(pin(os.fstat(f.fileno())) == expected, 'source member changed')
                                info = tarfile.TarInfo(name)
                                info.mode, info.size = stat.S_IMODE(st.st_mode) & 0o777, st.st_size
                                info.mtime = st.st_mtime_ns // 10**9
                                copy.seek(0)
                                tar.addfile(info, copy)
                        except Hold as err:
                            held.append({'path': name, 'reason': str(err)})
                            progress.held += 1
                            progress.log()
                            continue
                        finally:
                            os.close(pfd)
                        members.append(dict(path=name, size=info.size, mode=info.mode, mtime=info.mtime, sha256=sha))
                        pins.append(expected)
                        progress.files += 1
                        progress.captured += info.size
                        progress.log()
                zstd.stdin.close()
                require(zstd.wait() == 0, 'zstd compressor failed')
            finally:
                if zstd.poll() is None:
                    zstd.terminate()
    finally:
        scanner.close()
        os.close(fd)
    current, st = boundary(request)
    require(current == source and identity(st) == identity(root), 'source root changed')
    unchecked.update(idle(source))
    plan = dict(source=str(source), members=members, pins=pins, root=identity(root), held=held,
                uncheckablePids=sorted(unchecked))
    with (scratch / 'capture.json').open('w') as f:
        json.dump(plan, f, ensure_ascii=True, separators=(',', ':'))
    progress.log('complete')


def journal(f, **row):
    f.write(json.dumps(row, ensure_ascii=True, separators=(',', ':')) + '\n')
    f.flush()
    os.fsync(f.fileno())


def parent_fd(root_fd, path, screen_profiles=False):
    parent = os.dup(root_fd)
    try:
        require(not screen_profiles or not profile(parent), 'source profile changed')
        for component in path.split('/')[:-1]:
            child = os.open(component, DIR, dir_fd=parent)
            os.close(parent)
            parent = child
            st = os.fstat(parent)
            require(st.st_uid == os.getuid() and st.st_dev == os.fstat(root_fd).st_dev, 'non-owned or separate-filesystem parent')
            require(not screen_profiles or not profile(parent), 'source profile changed')
        return parent
    except BaseException:
        os.close(parent)
        raise


def absent(leaf, fd):
    try:
        os.stat(leaf, dir_fd=fd, follow_symlinks=False)
        return False
    except FileNotFoundError:
        return True


def rename_noreplace(old_fd, old, new_fd, new):
    func = ctypes.CDLL(None, use_errno=True).renameat2
    if func(old_fd, os.fsencode(old), new_fd, os.fsencode(new), 1) != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def retire(request, scratch):
    with (scratch / 'capture.json').open('rb') as f:
        require(digest(f) == request['captureSha256'], 'deletion capture identity mismatch')
        f.seek(0)
        plan = json.load(f)
    source, st = boundary(request)
    require(str(source) == plan['source'] and identity(st) == plan['root'], 'deletion root changed')
    unchecked = idle(source)
    root_fd = os.open(source, DIR)
    # The staging directory for rename is private and on the source filesystem.
    # Verify the moved inode before unlinking, never an unproved replacement.
    quarantine = None
    try:
        require(identity(os.fstat(root_fd)) == plan['root'], 'deletion root changed')
        journal_name = request.get('deleteJournal', 'delete.ndjson')
        require(re.fullmatch(r'delete(?:-\d{5})?\.ndjson', journal_name), 'invalid deletion journal name')
        with (scratch / journal_name).open('x') as log:
            journal(log, state='start', commit=request['commit'], captureSha256=request['captureSha256'],
                    uncheckablePids=sorted(unchecked))
            quarantine = Path(tempfile.mkdtemp(prefix='.offroot-delete-', dir=source))
            qfd = os.open(quarantine, DIR)
            try:
                for i, (row, expected) in enumerate(zip(plan['members'], plan['pins'], strict=True)):
                    name = row['path']
                    require(safe_name(name) and not protected_name(name), 'invalid deletion member')
                    leaf = name.rsplit('/', 1)[-1]
                    pfd = parent_fd(root_fd, name)
                    try:
                        current = os.stat(leaf, dir_fd=pfd, follow_symlinks=False)
                        require(pin(current) == expected and stat.S_ISREG(current.st_mode), 'deletion member changed')
                        saved = str(i)
                        journal(log, state='intent', path=name, quarantine=str(quarantine / saved))
                        rename_noreplace(pfd, leaf, qfd, saved)
                        try:
                            with os.fdopen(os.open(saved, FILE, dir_fd=qfd), 'rb') as f:
                                moved = os.fstat(f.fileno())
                                actual = pin(moved)
                                require(actual[:6] == expected[:6] and actual[7:] == expected[7:] and digest(f) == row['sha256'] and pin(os.fstat(f.fileno())) == actual, 'moved member differs from archive')
                            require(absent(leaf, pfd), 'source path reappeared')
                        except BaseException:
                            rename_noreplace(qfd, saved, pfd, leaf)
                            journal(log, state='restored', path=name)
                            raise
                        os.unlink(saved, dir_fd=qfd)
                        os.fsync(qfd)
                        os.fsync(pfd)
                        require(absent(leaf, pfd) and absent(saved, qfd), 'deletion absence not verified')
                        journal(log, state='absent', path=name)
                    finally:
                        os.close(pfd)
                journal(log, state='complete', count=len(plan['members']))
            finally:
                os.close(qfd)
    finally:
        if quarantine is not None:
            # Keep any stranded file in place on interruption or failed rollback.
            try:
                os.rmdir(quarantine.name, dir_fd=root_fd)
            except OSError:
                pass
        os.close(root_fd)


def verify_tar(parts, members, destination=None):
    expected = {r['path']: r for r in members}
    require(len(expected) == len(members) and all(safe_name(n) and not protected_name(n) for n in expected), 'unsafe or duplicate member manifest')
    errors = []
    with subprocess.Popen(['zstd', '-q', '-d', '-c'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as zstd:
        def feed():
            try:
                with zstd.stdin:
                    for part in parts:
                        with part.open('rb') as src:
                            shutil.copyfileobj(src, zstd.stdin, MIB)
            except BaseException as err:
                errors.append(err)
        writer = threading.Thread(target=feed)
        writer.start()
        try:
            with tarfile.open(fileobj=zstd.stdout, mode='r|') as archive:
                for item in archive:
                    row = expected.pop(item.name, None)
                    require(row is not None and item.type == tarfile.REGTYPE and item.sparse is None and item.size == row['size'] and item.mode == row['mode'] and item.mtime == row['mtime'], 'unexpected archive member or metadata')
                    out = None
                    if destination is not None:
                        target = destination.joinpath(*item.name.split('/'))
                        target.parent.mkdir(parents=True, exist_ok=True)
                        out = target.open('xb')
                    sha = hashlib.sha256()
                    try:
                        with archive.extractfile(item) as f:
                            while data := f.read(MIB):
                                sha.update(data)
                                if out is not None:
                                    out.write(data)
                        require(sha.hexdigest() == row['sha256'], 'archive member SHA-256 mismatch')
                        if out is not None:
                            os.fchmod(out.fileno(), item.mode)
                            os.utime(out.fileno(), (item.mtime, item.mtime))
                    finally:
                        if out is not None:
                            out.close()
            while zstd.stdout.read(MIB):
                pass
        finally:
            zstd.stdout.close()
            writer.join()
        require(not expected and not errors and zstd.wait() == 0, 'archive decompression or member coverage failed')


if __name__ == '__main__':
    try:
        action, directory, request = sys.argv[1:]
        scratch = Path(directory)
        require(scratch == scratch.resolve() and scratch.stat().st_uid == os.getuid() and scratch.stat().st_mode & 0o077 == 0, 'unsafe host scratch')
        {'scan': scan, 'snapshot': snapshot, 'retire': retire}[action](json.loads(request), scratch)
    except Exception as error:
        # Never print an exception that can quote payload bytes or a filename.
        print(str(error) if isinstance(error, Refused) else f'off-root {type(error).__name__}', file=sys.stderr)
        sys.exit(1)
