#!/usr/bin/env python3
"""Off-root snapshot host worker and streaming tar verifier."""
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import ctypes
import errno
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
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
SCREEN_VERSION = '2026-12-21.2'
PRIVATE = re.compile(r'(?:^|/)(?:\.git|\.ssh|\.gnupg|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.docker|\.aws|\.kube|\.android|\.config|\.bytedcli|\.remoteX|\.claude|\.env(?:[._-][^/]*)?|\.envrc|local\.properties|gradle\.properties|settings\.xml|credentials?(?:[._-][^/]*)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-][^/]*)?|cookies?(?:[._-][^/]*)?|login[ _-]?data[^/]*|session(?:s|store)?\.(?:json|sqlite)|(?:browser|chrome|chromium)[_-]?(?:profile|user[_-]?data)[^/]*|User Data|Local State|Web Data|Profiles?|keyrings?|auth\.json)(?:/|$)|\.(?:key|pem|p12|pfx|jks|keystore|keychain(?:-db)?|keytab|kdbx|cred|mobileprovision)$', re.I)
SIGNATURE = re.compile(rb'(?P<private_key>-----BEGIN (?:[A-Z0-9 ]{0,48} )?PRIVATE KEY-----|-----BEGIN PGP (?:PRIVATE KEY BLOCK|MESSAGE)-----)'
                       rb'|(?P<cloud_key>\b(?:AKIA|ASIA)[A-Z0-9]{16}\b)'
                       rb'|(?P<provider_token>\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{40,255}|xox[baprs]-[A-Za-z0-9-]{24,255})\b)'
                       rb'|(?P<jwt>\beyJ[A-Za-z0-9_-]{4,2048}\.eyJ[A-Za-z0-9_-]{4,2048}\.[A-Za-z0-9_-]{12,512}\b)'
                       rb'|(?P<auth_header>(?i:\bauthorization)["\']?[\t ]{0,32}[:=][\t ]{0,32}["\']?(?:Bearer|Basic)[\t ]{1,16}[A-Za-z0-9+_./=~-]{16,512}(?![\w.-]))'
                       rb'|(?P<credential_url>\b[a-z][a-z0-9+.-]{1,15}://[^\s/:@$}{]{1,128}:[^\s/@$}{]{1,256}@(?P<url_host>[A-Za-z0-9.-]+))')
SIGNATURE_HINTS = (b'PRIVATE KEY', b'BEGIN PGP', b'AKIA', b'ASIA', b'ghp_', b'gho_', b'ghu_', b'ghs_', b'ghr_',
                   b'github_pat_', b'xox', b'eyJ', b'Bearer', b'Basic', b'://')
KEY = rb'(?:password|passwd|_authToken|(?:api|access|secret|private)[_-]?key|(?:access|refresh|session|auth|id|sso)[_-]?token|client[_-]?secret|token)'
QUOTED = re.compile(rb'(?<![\w.-])["\']?(?P<key>' + KEY + rb')["\']?[\t ]{0,32}[:=][\t ]{0,32}(?P<q>["\'])(?P<value>[^"\'\r\n]{1,512})(?P=q)', re.I)
CONFIG = re.compile(rb'(?m)^[\t ]{0,80}(?:export[\t ]{1,16})?(?P<key>' + KEY + rb')[\t ]{0,32}[:=][\t ]{0,32}(?P<value>[^\s"\'#,;{}\[\]<>]{1,512})(?=[\t \r\n,;#]|$)', re.I)
CONFIG_SUFFIX = {'.json', '.yaml', '.yml', '.ini', '.cfg', '.conf', '.toml', '.properties', '.log', '.txt'}
EXAMPLE_URL = re.compile(rb'(?:^|\.)(?:example\.(?:com|org|net)|localhost|invalid|test)$', re.I)
PLACEHOLDER = re.compile(rb'(?:<[^>]*>|\$[^\s]*|\{\{.*\}\}|(?:process\.env\.|os\.getenv|os\.environ|env\.)[^\s]*|(?:your|example|dummy|fake|placeholder|mock|redacted|replace[-_]?me)[-_].*|(?:unset|null|none|true|false|nil|string|number|object|boolean|unknown|undefined|password|passwd|changeme|redacted|xxxx+|\d+))', re.I)
BUILD_DIRS = {'build', 'dist', 'dist-web', '.gradle', 'DerivedData', 'CMakeFiles', 'target'}
PACKAGE_CACHE = {('.cache', manager) for manager in ('pip', 'uv', 'npm', 'pnpm', 'yarn', 'pypoetry', 'go-build')}
PACKAGE_CACHE.update({('.npm', '_cacache'), ('.yarn', 'cache'), ('.m2', 'repository'), ('.cargo', 'registry')})


def regenerable(name):
    dirs = name.split('/')[:-1]
    if 'site-packages' in dirs:
        return 'python-site-packages'
    if '__pycache__' in dirs and name.endswith('.pyc'):
        return 'python-bytecode'
    if any(d in ('.venv', 'venv') for d in dirs):
        return 'python-venv'
    if 'node_modules' in dirs:
        return 'node-modules'
    if any(d in BUILD_DIRS for d in dirs):
        return 'build-output'
    if '.pnpm-store' in dirs or any(pair in PACKAGE_CACHE for pair in zip(dirs, dirs[1:])):
        return 'package-cache'
    return None


def content_rule(name, data):
    if any(word in data for word in SIGNATURE_HINTS):
        for hit in SIGNATURE.finditer(data):
            if hit.lastgroup == 'credential_url' and EXAMPLE_URL.search(hit['url_host']):
                continue
            return hit.lastgroup.replace('_', '-')
    lower = data.lower()
    if not any(word in lower for word in (b'key', b'token', b'password', b'passwd', b'secret')):
        return None
    patterns = (QUOTED, CONFIG) if PurePosixPath(name).suffix.lower() in CONFIG_SUFFIX else (QUOTED,)
    for pattern in patterns:
        for hit in pattern.finditer(data):
            value, key = hit['value'].strip(), hit['key'].lower()
            if not value or PLACEHOLDER.fullmatch(value) or b'${' in value or b'://' in value:
                continue
            if key in (b'password', b'passwd'):
                return 'password-literal'
            # Generic key names also occur in schemas, prose, tests and web
            # access-key labels. Require a token-shaped literal, not just a value.
            if len(value) >= 16 and re.search(rb'[A-Za-z]', value) and re.search(rb'[0-9]', value) and re.fullmatch(rb'[A-Za-z0-9._~+/=-]+', value):
                return 'key-or-token-literal'
    return None


class Refused(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def safe_name(name):
    return isinstance(name, str) and 0 < len(name) <= 4096 and all(x not in ('', '.', '..') for x in name.split('/')) and not any(ord(c) < 32 or 0x7f <= ord(c) < 0xa0 or 0xd800 <= ord(c) <= 0xdfff or c == '\\' for c in name)


def protected_name(name):
    return (PRIVATE.search(name) or
            re.search(r'(?:^|/)(?:\.chromium|\.cache/google-chrome|storage[-_]?state\.json|chrome-user-data[^/]*)(?:/|$)', name, re.I))


def member_type(mode):
    return {stat.S_IFREG: 'file', stat.S_IFLNK: 'symlink', stat.S_IFIFO: 'fifo', stat.S_IFSOCK: 'socket'}.get(stat.S_IFMT(mode))


def retirement_rule(name, kind, venv_root=None):
    if venv_root is not None:
        require(kind == 'symlink' and (venv_root == '.' or
                safe_name(venv_root) and not protected_name(venv_root) and name.startswith(venv_root + '/')),
                'invalid venv root for symlink')
        return 'python-venv'
    if kind in ('fifo', 'socket'):
        return 'stale-runtime-artifact'
    return regenerable(name) if kind in ('file', 'symlink') else None


def venv_marker(fd, dev):
    try:
        config = os.stat('pyvenv.cfg', dir_fd=fd, follow_symlinks=False)
        binaries = os.stat('bin', dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return (config.st_uid == binaries.st_uid == os.getuid() and config.st_dev == binaries.st_dev == dev and
            stat.S_ISREG(config.st_mode) and config.st_nlink == 1 and stat.S_ISDIR(binaries.st_mode))


def link_rule(target):
    require(isinstance(target, str) and target and '\x00' not in target, 'invalid symlink target')
    raw = os.fsencode(target)
    require(len(raw) <= 4096, 'invalid symlink target length')
    if protected_name(target.replace('\\', '/')):
        return 'credential-path'
    return content_rule('link-target.txt', raw)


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


def record_inaccessible(proc, metadata, uncheckable):
    # Linux gives protected procfs entries (e.g. non-dumpable SSH helpers)
    # kernel ownership even if the process itself runs as the SSH user.
    # Read only numeric UIDs, not argv, environment or process names.
    uid = os.geteuid()
    message = f'cannot inspect ordinary SSH-user PID {proc.name}'
    try:
        with (proc / 'status').open() as status:
            uids = next((line.split()[1:3] for line in status if line.startswith('Uid:')), [])
    except PermissionError:
        require(proc.stat().st_uid != uid, message)
        return
    if str(uid) in uids:
        try:
            owner = metadata.lstat().st_uid
        except PermissionError:
            raise Refused(message) from None
        require(owner == 0, message)
        uncheckable.add(int(proc.name))


def idle(source):
    # Check all accessible references without reading command lines or environments.
    uncheckable = set()
    for proc in process_entries():
        if not proc.name.isdigit() or int(proc.name) == os.getpid():
            continue
        try:
            descriptors = proc / 'fd'
            try:
                fd_paths = list(descriptors.iterdir())
            except PermissionError:
                record_inaccessible(proc, descriptors, uncheckable)
                fd_paths = []
            for fd in [proc / 'cwd', *fd_paths]:
                try:
                    dest = os.readlink(fd).removesuffix(' (deleted)')
                except (FileNotFoundError, ProcessLookupError):
                    continue
                except PermissionError:
                    record_inaccessible(proc, fd if fd.name == 'cwd' else descriptors, uncheckable)
                    continue
                if dest.startswith('/'):
                    require(not under(Path(dest), source), f'source in use by PID {proc.name}')
        except (FileNotFoundError, ProcessLookupError):
            continue
    return uncheckable


def socket_idle(path):
    # proc fd links identify socket inodes, not their filesystem bind paths.
    # A relative bind need not be relative to the process's current cwd, so
    # err on the side of leaving matching relative names alone.
    with open('/proc/net/unix', errors='surrogateescape') as table:
        next(table)
        for line in table:
            columns = line.rstrip('\n').split(maxsplit=6)
            if len(columns) == 7 and (bound_name := columns[-1].partition(' ')[2]):
                bound = Path(os.path.normpath(bound_name))
                matches = bound == path if bound.is_absolute() else bound.name == path.name
                require(not matches, 'source contains a live Unix socket')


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
    def __init__(self, reason, rule=None):
        super().__init__(reason)
        self.rule = rule


class ContainerLimit(Exception):
    pass


class Screen:
    def __init__(self, scratch, progress):
        self.scratch = scratch
        self.progress = progress

    def room(self, size):
        disk = os.statvfs(self.scratch)
        require(size + 2 * 2**30 <= disk.f_bavail * disk.f_frsize, 'insufficient host scratch for screened file')

    def screened(self, name, src, size, spool, depth=0, budget=None):
        if spool is not None and size > 8 * MIB:
            self.room(size)
        if budget is None:
            budget = [4 * 2 ** 30]
        first = src.read(512)
        src.seek(0)
        zipped = first.startswith((b'PK\x03\x04', b'PK\x05\x06'))
        gz = first.startswith(b'\x1f\x8b\x08')
        tarred = first[257:262] == b'ustar'
        if zipped or gz or tarred:
            if depth == 2:
                raise Hold('container-screen-incomplete', 'nesting-limit')
            self.container(name, src, zipped, gz, depth, budget)
            src.seek(0)
        # Opaque is not sensitive by itself. Inspect signatures directly in
        # binary bytes too, and keep windows bounded/overlapped across reads.
        prev = b''
        sha = hashlib.sha256()
        remaining = size
        while remaining:
            data = src.read(min(MIB, remaining))
            require(data, 'source truncated during capture')
            remaining -= len(data)
            self.progress.scan(len(data))
            window = prev + data
            if rule := content_rule(name, window):
                raise Hold('protected-content', rule)
            prev = window[-8192:]
            sha.update(data)
            if spool is not None:
                spool.write(data)
        if src.read(1):
            raise ValueError('source grew during capture')
        return sha.hexdigest()

    def container(self, name, src, zipped, gz, depth, budget):
        def member(label, f, size):
            budget[0] -= size
            if budget[0] < 0:
                raise ContainerLimit
            self.room(size)
            with tempfile.TemporaryFile(dir=self.scratch) as data:
                remaining = size
                while remaining:
                    chunk = f.read(min(MIB, remaining))
                    if not chunk:
                        raise ContainerLimit
                    remaining -= len(chunk)
                    data.write(chunk)
                if f.read(1):
                    raise ContainerLimit
                data.seek(0)
                self.screened(label, data, size, None, depth + 1, budget)
        try:
            if zipped:
                with zipfile.ZipFile(src) as z:
                    if any(protected_name(item.filename.replace('\\', '/')) for item in z.infolist()):
                        raise Hold('protected-container-path', 'credential-path')
                    if rule := content_rule('archive-comment.txt', z.comment):
                        raise Hold('protected-content', rule)
                    for item in z.infolist():
                        if item.flag_bits & 1:
                            raise Hold('container-screen-incomplete', 'encrypted-member')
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
                            raise ContainerLimit
                        self.room(len(chunk))
                        data.write(chunk)
                    data.seek(0)
                    inner = name[:-4] + '.tar' if name.endswith('.tgz') else str(PurePosixPath(name).with_suffix(''))
                    if protected_name(inner):
                        raise Hold('protected-container-path', 'credential-path')
                    self.screened(inner, data, size, None, depth + 1, budget)
            else:
                with tarfile.open(fileobj=src, mode='r|') as archive:
                    for item in archive:
                        if protected_name(item.name.replace('\\', '/')) or (item.linkname and protected_name(item.linkname.replace('\\', '/'))):
                            raise Hold('protected-container-path', 'credential-path')
                        if item.isreg():
                            with archive.extractfile(item) as f:
                                member(item.name, f, item.size)
        except ContainerLimit:
            raise Hold('container-screen-incomplete', 'expanded-size-limit') from None
        except (OSError, EOFError, RuntimeError, tarfile.TarError, zipfile.BadZipFile, NotImplementedError):
            raise Hold('container-screen-incomplete', 'unreadable-container') from None


def profile(fd):
    return not absent('Local State', fd) or (not absent('Preferences', fd) and
            (not absent('Network', fd) or not absent('Cookies', fd)))


class Progress:
    def __init__(self, chunk):
        self.chunk = chunk
        self.start = self.last = time.monotonic()
        self.scanned = self.captured = self.files = self.held = self.regen = 0
        self.lock = threading.Lock()

    def scan(self, size):
        with self.lock:
            self.scanned += size
            self.log()

    def log(self, state='running'):
        now = time.monotonic()
        if state == 'running' and now - self.last < 5:
            return
        elapsed = max(0.001, now - self.start)
        print(f'capture chunk={self.chunk} state={state} scannedBytes={self.scanned} '
              f'capturedBytes={self.captured} capturedFiles={self.files} heldFiles={self.held} regenerableFiles={self.regen} '
              f'elapsedSeconds={elapsed:.3f} captureMiBPerSec={self.captured / MIB / elapsed:.2f}',
              file=sys.stderr, flush=True)
        self.last = now


def inventory(source, root):
    # Metadata only: never enumerate protected subtrees or open their files.
    candidates, held = [], []

    def walk(fd, prefix, venv_root=None):
        if profile(fd):
            held.append({'path': prefix or '.', 'reason': 'protected-profile'})
            return
        directory = pin(os.fstat(fd))
        leaves = sorted(os.listdir(fd))
        if 'pyvenv.cfg' in leaves and venv_marker(fd, root.st_dev):
            venv_root = prefix or '.'
        for leaf in leaves:
            name = f'{prefix}/{leaf}' if prefix else leaf
            st = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
            require(st.st_uid == os.getuid() and st.st_dev == root.st_dev, 'non-owned or separate-filesystem member')
            if not safe_name(name) or protected_name(name):
                held.append({'path': name, 'reason': 'protected-path'})
            elif stat.S_ISDIR(st.st_mode):
                child = os.open(leaf, DIR, dir_fd=fd)
                try:
                    require(pin(os.fstat(child)) == pin(st), 'source directory changed')
                    walk(child, name, venv_root)
                finally:
                    os.close(child)
            elif member_type(st.st_mode) is not None and st.st_nlink == 1:
                item = {'path': name, 'pin': pin(st)}
                if venv_root is not None and stat.S_ISLNK(st.st_mode) and regenerable(name) is None:
                    item['venvRoot'] = venv_root
                candidates.append(item)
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
    scanner = Screen(scratch, progress)
    members, pins, rebuildable = [], [], []
    fd = os.open(source, DIR)

    def screen(row):
        name, expected = row['path'], row['pin']
        require(safe_name(name) and not protected_name(name), 'invalid capture member')
        pfd = parent_fd(fd, name, screen_profiles=True)
        copy = None
        try:
            leaf = name.rsplit('/', 1)[-1]
            st = os.stat(leaf, dir_fd=pfd, follow_symlinks=False)
            kind = member_type(st.st_mode)
            require(pin(st) == expected and kind is not None and st.st_nlink == 1, 'source member changed')
            venv_root = row.get('venvRoot')
            rule = retirement_rule(name, kind, venv_root)
            item = dict(path=name, size=st.st_size)
            if venv_root is not None:
                marker = 'pyvenv.cfg' if venv_root == '.' else f'{venv_root}/pyvenv.cfg'
                vfd = parent_fd(fd, marker, screen_profiles=True)
                try:
                    require(venv_marker(vfd, root.st_dev), 'Python environment marker changed')
                finally:
                    os.close(vfd)
                item['venvRoot'] = venv_root
            if kind == 'file':
                with os.fdopen(os.open(leaf, FILE, dir_fd=pfd), 'rb') as f:
                    require(pin(os.fstat(f.fileno())) == expected, 'source member changed')
                    # The tar reads the screened copy, not a second read of the live inode.
                    if rule is None:
                        copy = tempfile.SpooledTemporaryFile(max_size=8 * MIB, dir=scratch)
                    item['sha256'] = scanner.screened(name, f, st.st_size, copy)
                    require(pin(os.fstat(f.fileno())) == expected, 'source member changed')
            else:
                item['type'] = kind
                if kind == 'symlink':
                    target = os.readlink(leaf, dir_fd=pfd)
                    if target_rule := link_rule(target):
                        raise Hold('protected-link-target', target_rule)
                    item['target'] = target
                elif kind == 'socket':
                    socket_idle(source / name)
                require(pin(os.stat(leaf, dir_fd=pfd, follow_symlinks=False)) == expected, 'source member changed')
            if rule is not None:
                return 'regenerable', dict(item, rule=rule, pin=expected), None
            if kind == 'symlink':
                item['size'] = 0
            return 'archive', dict(item, mode=stat.S_IMODE(st.st_mode) & 0o777, mtime=st.st_mtime_ns // 10**9), copy
        except Hold as error:
            if copy is not None:
                copy.close()
            return 'held', dict(path=name, reason=str(error), **({'rule': error.rule} if error.rule else {})), None
        except BaseException:
            if copy is not None:
                copy.close()
            raise
        finally:
            os.close(pfd)

    def write(tar, row, result):
        kind, item, copy = result
        if kind == 'archive':
            info = tarfile.TarInfo(item['path'])
            info.size, info.mode, info.mtime = item['size'], item['mode'], item['mtime']
            if item.get('type') == 'symlink':
                info.type, info.linkname = tarfile.SYMTYPE, item['target']
                tar.addfile(info)
            else:
                with copy:
                    copy.seek(0)
                    tar.addfile(info, copy)
            members.append(item)
            pins.append(row['pin'])
        elif kind == 'regenerable':
            rebuildable.append(item)
        else:
            held.append(item)
        with progress.lock:
            progress.files += kind == 'archive'
            progress.captured += item['size'] if kind == 'archive' else 0
            progress.held += kind == 'held'
            progress.regen += kind == 'regenerable'
            progress.log()

    try:
        require(identity(os.fstat(fd)) == identity(root), 'source root changed')
        # Bound both workers and queued copies. A large file is screened alone
        # to avoid two large spools competing for space. The chunk watchdog is
        # the only time limit; no successful chunk silently loses a slow file.
        with subprocess.Popen(['zstd', '-q', '-1', '-T1', '-c'], stdin=subprocess.PIPE) as zstd, ThreadPoolExecutor(max_workers=2) as pool:
            pending = deque()
            try:
                with tarfile.open(fileobj=zstd.stdin, mode='w|', format=tarfile.PAX_FORMAT) as tar:
                    def flush_one():
                        item, future = pending.popleft()
                        write(tar, item, future.result())

                    for row in rows:
                        if row['pin'][4] > 8 * MIB:
                            while pending:
                                flush_one()
                            write(tar, row, screen(row))
                        else:
                            pending.append((row, pool.submit(screen, row)))
                            if len(pending) == 4:
                                flush_one()
                    while pending:
                        flush_one()
                zstd.stdin.close()
                require(zstd.wait() == 0, 'zstd compressor failed')
            finally:
                if zstd.poll() is None:
                    zstd.terminate()
                pool.shutdown(wait=True, cancel_futures=True)
                for _, future in pending:
                    if not future.cancelled() and future.exception() is None and (copy := future.result()[2]) is not None:
                        copy.close()
    finally:
        os.close(fd)
    current, st = boundary(request)
    require(current == source and identity(st) == identity(root), 'source root changed')
    unchecked.update(idle(source))
    plan = dict(source=str(source), members=members, pins=pins, root=identity(root), held=held,
                regenerable=rebuildable, screenVersion=SCREEN_VERSION, uncheckablePids=sorted(unchecked))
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


@contextmanager
def deletion_step(path, operation):
    try:
        yield
    except OSError as error:
        name = errno.errorcode.get(error.errno, 'EIO')
        raise Refused(f'delete path={json.dumps(path)} operation={operation} errno={name}') from None
    except Refused as error:
        if str(error).startswith('delete path='):
            raise
        raise Refused(f'delete path={json.dumps(path)} operation={operation} errno=ESTALE: {error}') from None


def stat_entry(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


class DirectoryModes:
    def __init__(self, root, source, log):
        self.root, self.source, self.log = root, source, log
        self.root_id = identity(os.fstat(root))
        self.pending = {}

    def checked(self, fd, expected=None):
        st = os.fstat(fd)
        require(stat.S_ISDIR(st.st_mode) and st.st_dev == self.root_id[0] and st.st_uid == os.getuid() and
                (expected is None or identity(st) == expected), 'directory identity changed or not owned')
        return st

    def mode_fd(self, fd, path, expected):
        st = self.checked(fd, expected)
        if sys.platform == 'linux':
            require(os.readlink(f'/proc/self/fd/{fd}') == str(self.source / path), 'directory left approved path')
        return stat.S_IMODE(st.st_mode)

    def restore(self, fd, entry):
        path, original = entry['path'], entry['mode']
        with deletion_step(path, 'restore-directory-mode'):
            before = self.mode_fd(fd, path, entry['identity'])
            require(before in (original, original | 0o300), 'directory mode changed outside the journal')
            if before != original:
                os.fchmod(fd, original)
                require(stat.S_IMODE(self.checked(fd, entry['identity']).st_mode) == original, 'mode restoration readback failed')
            os.fsync(fd)
            journal(self.log, state='mode-restored', path=path)
            self.pending.pop(path)

    @contextmanager
    def writable(self, fd, path, bits=0o300):
        with deletion_step(path, 'prepare-directory-mode'):
            st = self.checked(fd)
            original = stat.S_IMODE(st.st_mode)
            entry = None
            if original & bits != bits:
                require(path not in self.pending, 'unreconciled directory mode')
                require(not (original & stat.S_ISGID) or st.st_gid in {os.getegid(), *os.getgroups()},
                        'cannot preserve directory setgid bit')
                entry = dict(path=path, mode=original, identity=identity(st))
                journal(self.log, state='mode-intent', **entry)
                self.pending[path] = entry
        try:
            if entry is not None:
                with deletion_step(path, 'add-owner-write-search'):
                    require(self.mode_fd(fd, path, entry['identity']) == original, 'directory mode changed')
                    os.fchmod(fd, original | 0o300)
                    require(stat.S_IMODE(self.checked(fd, entry['identity']).st_mode) == original | 0o300,
                            'temporary mode readback failed')
                    os.fsync(fd)
            yield
        finally:
            if entry is not None:
                self.restore(fd, entry)

    @contextmanager
    def parent(self, name, check_leaf=True):
        # Keep only the ancestors whose search permissions need changing open.
        with ExitStack() as stack:
            fd = self.root
            prefix = '.'
            for component in name.split('/')[:-1]:
                stack.enter_context(self.writable(fd, prefix, bits=0o100))
                with deletion_step(name, 'open-parent-no-follow'):
                    require(not profile(fd), 'source profile changed')
                    fd = os.open(component, DIR, dir_fd=fd)
                    stack.callback(os.close, fd)
                    self.checked(fd)
                prefix = component if prefix == '.' else f'{prefix}/{component}'
            if check_leaf:
                stack.enter_context(self.writable(fd, prefix, bits=0o100))
                with deletion_step(name, 'check-parent'):
                    require(not profile(fd), 'source profile changed')
            yield fd, prefix

    def recover(self):
        # Restore deeper directories first so their ancestors remain searchable.
        for path in sorted(self.pending, key=lambda p: (p != '.', p.count('/')), reverse=True):
            with deletion_step(path, 'open-mode-recovery-directory'):
                with self.parent(path + '/_' if path != '.' else '_', check_leaf=False) as (fd, _):
                    self.restore(fd, self.pending[path])


def retirement_rows(plan, request):
    rebuildable = plan.get('regenerable', [])
    require(not rebuildable or (request.get('deleteAfterVerify') is True and
            plan.get('screenVersion') in ('2026-12-21.1', SCREEN_VERSION)), 'regenerable deletion requires an approved manifest')
    rows = [(row, expected, 'archive') for row, expected in zip(plan['members'], plan['pins'], strict=True)]
    for row in rebuildable:
        # A custom venv marker may already have been archived and removed by an earlier chunk.
        require(retirement_rule(row['path'], row.get('type', 'file'), row.get('venvRoot')) == row['rule'] and
                row['size'] == row['pin'][4], 'regenerable deletion rule mismatch')
        rows.append((row, row['pin'], 'regenerable'))
    for row, expected, kind in rows:
        name, entry_type = row['path'], row.get('type', 'file')
        require(safe_name(name) and not protected_name(name) and len(expected) == 8 and entry_type == member_type(expected[3]) and
                expected[7] == 1 and (kind == 'regenerable' or entry_type in ('file', 'symlink')), 'invalid deletion member')
        if entry_type == 'symlink':
            require(not link_rule(row['target']), 'invalid deletion symlink target')
    require(len({r['path'] for r, _, _ in rows}) == len(rows), 'duplicate deletion member')
    return rows


def quarantine_entry(source, raw, index):
    p = Path(raw)
    require(p.parent.parent == source and re.fullmatch(r'\.offroot-delete-[a-z0-9_-]{8,64}', p.parent.name) and
            p.name == str(index), 'invalid journal quarantine path')
    return p.parent.name, p.name


def replay(log, rows, source, request, modes):
    log.seek(0)
    events = log.readlines()
    if events and not events[-1].endswith('\n'):
        # An incomplete final record cannot authorize a mutation: every
        # write-ahead record was flushed and synced before the mutation.
        log.seek(0)
        for _ in events[:-1]:
            log.readline()
        log.truncate(log.tell())
        events.pop()
    log.seek(0, os.SEEK_END)
    index, pending, staged, complete = 0, None, False, False
    quarantines = set()
    if not events:
        return index, pending, staged, complete, False, quarantines
    parents = {str(p) for row, _, _ in rows for p in PurePosixPath(row['path']).parents}
    start = json.loads(events[0])
    require(start.get('state') == 'start' and start.get('commit') == request['commit'] and
            start.get('captureSha256') == request['captureSha256'], 'deletion journal binding differs')
    for line in events[1:]:
        event = json.loads(line)
        state = event['state']
        require(not complete, 'unexpected event after deletion completion')
        if state == 'mode-intent':
            path, mode, ident = event['path'], event['mode'], event['identity']
            require(path in parents and path not in modes.pending and
                    type(mode) is int and 0 <= mode <= 0o7777 and mode & 0o300 != 0o300 and
                    isinstance(ident, list) and len(ident) == 3 and ident[0] == modes.root_id[0] and ident[2] == os.getuid(),
                    'invalid directory mode journal')
            modes.pending[path] = event
        elif state == 'mode-restored':
            require(event['path'] in modes.pending, 'directory mode restoration without intent')
            modes.pending.pop(event['path'])
        elif state == 'resume':
            continue
        elif state == 'complete':
            require(index == len(rows) == event['count'] and not pending and not modes.pending, 'incomplete deletion journal')
            complete = True
        else:
            require(index < len(rows), 'journal row exceeds capture')
            row, _, kind = rows[index]
            require(event['path'] == row['path'], 'journal member differs from capture')
            if state == 'intent':
                require(pending is None and event['kind'] == kind, 'unexpected deletion intent')
                pending = quarantine_entry(source, event['quarantine'], index)
                quarantines.add(pending[0])
            elif state == 'staged':
                require(pending is not None and not staged, 'unexpected staged deletion')
                staged = True
            elif state == 'absent':
                require(pending is not None and event['kind'] == kind, 'absence without matching intent')
                index, pending, staged = index + 1, None, False
            else:
                # A legacy rollback may have changed the inode ctime. Treat it
                # as unresolved, and require the original capture pin on retry.
                require(state == 'restored' and pending is not None and not staged, 'unexpected deletion event')
    return index, pending, staged, complete, True, quarantines


@contextmanager
def quarantine_fd(modes, name, create=False):
    with deletion_step('.', 'open-private-quarantine'):
        if create and stat_entry(modes.root, name) is None:
            with modes.writable(modes.root, '.'):
                os.mkdir(name, mode=0o700, dir_fd=modes.root)
                os.fsync(modes.root)
        try:
            fd = os.open(name, DIR, dir_fd=modes.root)
        except FileNotFoundError:
            require(not create, 'new quarantine vanished')
            fd = None
        if fd is not None:
            try:
                require(stat.S_IMODE(modes.checked(fd).st_mode) == 0o700, 'unsafe quarantine permissions')
            except BaseException:
                os.close(fd)
                raise
    try:
        yield fd
    finally:
        if fd is not None:
            os.close(fd)


def retire_member(log, modes, source, row, expected, kind, pending, staged, index, new_quarantine):
    name, entry_type = row['path'], row.get('type', 'file')
    leaf, saved = name.rsplit('/', 1)[-1], str(index)
    qname = pending[0] if pending is not None else new_quarantine
    with modes.parent(name) as (pfd, parent):
        with deletion_step(name, 'reconcile-intent'):
            current = stat_entry(pfd, leaf)
            if current is not None:
                require(pin(current) == expected, 'deletion member changed')
        with quarantine_fd(modes, qname, create=current is not None) as qfd:
            with deletion_step(name, 'reconcile-intent'):
                moved = stat_entry(qfd, saved) if qfd is not None else None
                require(not (current is not None and moved is not None), 'both original and quarantine exist')
                require(current is not None or (pending is not None and (moved is not None or staged)),
                        'neither original nor verified staged entry exists')
                require(not staged or current is None, 'original reappeared after staging')
                if entry_type == 'socket':
                    socket_idle(source / name)
            if current is not None:
                with modes.writable(pfd, parent):
                    if pending is None:
                        with deletion_step(name, 'journal-intent'):
                            journal(log, state='intent', path=name, kind=kind, quarantine=str(source / qname / saved))
                    with deletion_step(name, 'rename-to-quarantine'):
                        rename_noreplace(pfd, leaf, qfd, saved)
            if current is not None or moved is not None:
                with deletion_step(name, 'verify-quarantine-entry'):
                    actual = pin(os.stat(saved, dir_fd=qfd, follow_symlinks=False))
                    message = 'moved member differs from screened capture'
                    require(actual[:6] == expected[:6] and actual[7:] == expected[7:], message)
                    if entry_type == 'file':
                        with os.fdopen(os.open(saved, FILE, dir_fd=qfd), 'rb') as f:
                            require(pin(os.fstat(f.fileno())) == actual and digest(f) == row['sha256'] and
                                    pin(os.fstat(f.fileno())) == actual, message)
                    elif entry_type == 'symlink':
                        require(os.readlink(saved, dir_fd=qfd) == row['target'], message)
                    elif entry_type == 'socket':
                        socket_idle(source / name)
                    require(pin(os.stat(saved, dir_fd=qfd, follow_symlinks=False)) == actual and absent(leaf, pfd), message)
                    if not staged:
                        os.fsync(pfd)
                        os.fsync(qfd)
                        journal(log, state='staged', path=name)
                with deletion_step(name, 'unlink-quarantine-entry'):
                    require(pin(os.stat(saved, dir_fd=qfd, follow_symlinks=False)) == actual, 'quarantined entry changed')
                    os.unlink(saved, dir_fd=qfd)
            with deletion_step(name, 'readback-absence'):
                if qfd is not None:
                    os.fsync(qfd)
                os.fsync(pfd)
                require(absent(leaf, pfd) and (qfd is None or absent(saved, qfd)), 'deletion absence not verified')
                journal(log, state='absent', path=name, kind=kind)


def retire(request, scratch):
    with deletion_step('.', 'prepare-retirement'):
        with (scratch / 'capture.json').open('rb') as f:
            require(digest(f) == request['captureSha256'], 'deletion capture identity mismatch')
            f.seek(0)
            plan = json.load(f)
        source, st = boundary(request)
        require(str(source) == plan['source'] and identity(st) == plan['root'], 'deletion root changed')
        rows = retirement_rows(plan, request)
        journal_name = request.get('deleteJournal', 'delete.ndjson')
        require(re.fullmatch(r'delete(?:-\d{5})?\.ndjson', journal_name), 'invalid deletion journal name')
        new_quarantine = '.offroot-delete-' + hashlib.sha256(os.fsencode(str(scratch / journal_name))).hexdigest()[:32]
    with deletion_step('.', 'retire'):
        with (scratch / '.retire.lock').open('a') as lock, ExitStack() as stack:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            root_fd = os.open(source, DIR)
            stack.callback(os.close, root_fd)
            require(identity(os.fstat(root_fd)) == plan['root'], 'deletion root changed')
            with (scratch / journal_name).open('a+', encoding='ascii') as log:
                modes = DirectoryModes(root_fd, source, log)
                index, pending, staged, complete, started, cleanup = replay(log, rows, source, request, modes)
                if complete:
                    return
                modes.recover()
                unchecked = idle(source)
                if not started:
                    journal(log, state='start', commit=request['commit'], captureSha256=request['captureSha256'],
                            uncheckablePids=sorted(unchecked))
                    scratch_fd = os.open(scratch, DIR)
                    try:
                        os.fsync(scratch_fd)
                    finally:
                        os.close(scratch_fd)
                else:
                    journal(log, state='resume', uncheckablePids=sorted(unchecked))
                cleanup.add(new_quarantine)
                for i in range(index, len(rows)):
                    row, expected, kind = rows[i]
                    retire_member(log, modes, source, row, expected, kind, pending, staged, i, new_quarantine)
                    pending, staged = None, False
                for name in sorted(cleanup):
                    with modes.writable(root_fd, '.', bits=0o100), quarantine_fd(modes, name) as fd:
                        if fd is not None:
                            with deletion_step('.', 'remove-empty-quarantine'), modes.writable(root_fd, '.'):
                                require(identity(os.stat(name, dir_fd=root_fd, follow_symlinks=False)) == identity(os.fstat(fd)),
                                        'quarantine directory changed')
                                os.rmdir(name, dir_fd=root_fd)
                                os.fsync(root_fd)
                journal(log, state='complete', count=len(rows))


def validate_archive_member(row):
    fields = {'path', 'size', 'mode', 'mtime'}
    require(safe_name(row['path']) and not protected_name(row['path']) and type(row['size']) is int and row['size'] >= 0 and
            type(row['mode']) is int and 0 <= row['mode'] <= 0o777 and type(row['mtime']) is int, 'invalid archive member receipt')
    if row.get('type') == 'symlink':
        require(set(row) == fields | {'type', 'target'} and row['size'] == 0 and not link_rule(row['target']),
                'invalid archive symlink receipt')
    else:
        require(set(row) == fields | {'sha256'} and re.fullmatch(r'[a-f0-9]{64}', row['sha256']), 'invalid archive member receipt')


def restore_parent(destination, name):
    fd = os.open(destination, DIR)
    try:
        for component in name.split('/')[:-1]:
            try:
                os.mkdir(component, mode=0o700, dir_fd=fd)
            except FileExistsError:
                pass
            child = os.open(component, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def verify_tar(parts, members, destination=None):
    for row in members:
        validate_archive_member(row)
    expected = {r['path']: r for r in members}
    require(len(expected) == len(members), 'unsafe or duplicate member manifest')
    for name in expected:
        parents = PurePosixPath(name).parents
        require(all(str(parent) not in expected for parent in parents), 'archive member would be used as a directory')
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
                    require(row is not None and item.sparse is None and item.size == row['size'] and item.mode == row['mode'] and
                            item.mtime == row['mtime'], 'unexpected archive member or metadata')
                    if row.get('type') == 'symlink':
                        require(item.type == tarfile.SYMTYPE and item.linkname == row['target'], 'archive symlink target mismatch')
                        if destination is not None:
                            pfd = restore_parent(destination, item.name)
                            try:
                                leaf = item.name.rsplit('/', 1)[-1]
                                os.symlink(row['target'], leaf, dir_fd=pfd)
                                os.utime(leaf, (item.mtime, item.mtime), dir_fd=pfd, follow_symlinks=False)
                            finally:
                                os.close(pfd)
                        continue
                    require(item.type == tarfile.REGTYPE and not item.linkname, 'unexpected archive member type')
                    out = None
                    if destination is not None:
                        pfd = restore_parent(destination, item.name)
                        try:
                            leaf = item.name.rsplit('/', 1)[-1]
                            out = os.fdopen(os.open(leaf, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=pfd), 'wb')
                        finally:
                            os.close(pfd)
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
        if action == 'retire':
            def interrupt(_signum, _frame):
                # Let the active chmod context restore its original mode.
                raise InterruptedError(errno.EINTR, 'retirement interrupted')
            signal.signal(signal.SIGTERM, interrupt)
        {'scan': scan, 'snapshot': snapshot, 'retire': retire}[action](json.loads(request), scratch)
    except Exception as error:
        # Never print an exception that can quote payload bytes or a filename.
        print(str(error) if isinstance(error, Refused) else f'off-root {type(error).__name__}', file=sys.stderr)
        sys.exit(1)
