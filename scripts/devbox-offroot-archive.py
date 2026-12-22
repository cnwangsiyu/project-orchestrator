#!/usr/bin/env python3
"""Relay an approved off-root snapshot through the mini's private archive."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
import importlib.util
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import uuid

HERE = Path(__file__).resolve().parent


def module(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


engine = module('offroot', HERE / 'lib/devbox-offroot.py')
archive = module('archive', HERE / 'devbox-bulk-archive.py')
require = engine.require
SLUG = re.compile(r'[a-z][a-z0-9-]{0,62}[a-z0-9]|[a-z]')
OID = re.compile(r'[a-f0-9]{40}')
SHA = re.compile(r'[a-f0-9]{64}')
GIB = 2 ** 30
CHUNK_FILES = 8192
ENDPOINT = 'Endpoint=https://code.byted.org/wangsiyu.chris/devbox-archive.git/info/lfs ('


def command(argv, *, data=None, src=None, out=None, check=True, timeout=120, env=None):
    require(data is None or src is None, 'ambiguous command input')
    opts = {'input': data} if data is not None else {'stdin': src or subprocess.DEVNULL}
    result = subprocess.run(argv, **opts, stdout=out or subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, env=env)
    if check and result.returncode:
        tool = Path(argv[0]).name
        operation = argv[1] if len(argv) > 1 and argv[1] in ('take', 'return', 'slot-host') else 'operation'
        raise engine.Refused(f'{tool} {operation} failed (exit {result.returncode})')
    return result


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=True, separators=(',', ':'), sort_keys=True) + '\n').encode()


def receipt(path, data):
    with path.open('xb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    d = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(d)
    finally:
        os.close(d)


def now():
    return datetime.now(timezone.utc).isoformat()


def stamp(args):
    return f'offroot/{args.host}/{args.project}/{args.label}'


def valid(args):
    require(str(ipaddress.IPv4Address(args.host)) == args.host, 'host must be a registered IPv4 devbox')
    require(SLUG.fullmatch(args.project) and SLUG.fullmatch(args.label), 'invalid project or label')


def pointer(row):
    return f'version https://git-lfs.github.com/spec/v1\noid sha256:{row["sha256"]}\nsize {row["size"]}\n'.encode()


class Git:
    def __init__(self, folder, timeout):
        self.folder = folder
        self.timeout = timeout
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(('GIT_', 'GIT_LFS_'))}
        self.env.update(GIT_TERMINAL_PROMPT='0', GIT_LFS_SKIP_SMUDGE='1', GIT_AUTHOR_NAME='Devbox Archive',
                        GIT_AUTHOR_EMAIL='devbox-archive@localhost', GIT_COMMITTER_NAME='Devbox Archive',
                        GIT_COMMITTER_EMAIL='devbox-archive@localhost')
        folder.mkdir(mode=0o700)
        self('init', '-q', '--template=')
        self('config', '--local', 'lfs.storage', str(folder / '.git/lfs'))
        self('config', '--local', 'lfs.concurrenttransfers', '1')
        self('remote', 'add', 'origin', archive.ORIGIN)
        for args in [(), ('--push',)]:
            require(self('remote', 'get-url', *args, 'origin').decode().strip() == archive.ORIGIN, 'archive origin rewritten')
        for key in ['lfs.url', 'lfs.pushurl', 'remote.origin.lfsurl', 'remote.origin.lfspushurl']:
            require(self.result('config', '--get', key, check=False).returncode == 1, 'LFS endpoint override refused')
        require(any(x.startswith(ENDPOINT) for x in self('lfs', 'env').decode().splitlines()), 'private LFS endpoint was not verified')

    def argv(self, *args):
        return ['git', '-C', str(self.folder), '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
                '-c', 'core.hooksPath=/dev/null', *args]

    def result(self, *args, **kwargs):
        return command(self.argv(*args), timeout=self.timeout, env=self.env, **kwargs)

    def __call__(self, *args, **kwargs):
        return self.result(*args, **kwargs).stdout

    def blob(self, path, data):
        oid = self('hash-object', '-w', '--stdin', data=data).decode().strip()
        require(OID.fullmatch(oid), 'unexpected archive blob ID')
        self('update-index', '--add', '--cacheinfo', f'100644,{oid},{path}')

    def remote_tip(self, ref):
        reply = self('ls-remote', '--refs', 'origin', ref).decode().strip()
        if not reply:
            return None
        oid, actual = reply.split('\t')
        require(OID.fullmatch(oid) and actual == ref, 'unexpected archive ref identity')
        return oid

    def object(self, row):
        sha = row['sha256']
        return self.folder / '.git/lfs/objects' / sha[:2] / sha[2:4] / sha


def part_plan(manifest, prefix):
    require(manifest.get('schema') == 1 and manifest['prefix'] == prefix and isinstance(manifest.get('members'), list), 'invalid snapshot manifest')
    parts = manifest['parts']
    require(0 < len(parts) <= 10000, 'invalid archive part count')
    for i, row in enumerate(parts):
        require(row['name'] == f'part-{i:04d}' and SHA.fullmatch(row['sha256']) and type(row['size']) is int and 0 < row['size'] <= engine.PART, 'invalid archive part')
    return parts


def checksummed(row, file):
    st = file.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_size == row['size'], 'part size or type mismatch')
    with file.open('rb') as f:
        require(engine.digest(f) == row['sha256'], 'part SHA-256 mismatch')


def split(git, stream, prefix, part_size=engine.PART):
    require(0 < part_size <= engine.PART, 'invalid archive part bound')
    parts = []
    while len(parts) < 10000:
        name = f'part-{len(parts):04d}'
        first = stream.read(min(part_size, engine.MIB))
        if not first:
            return parts
        h, size = hashlib.sha256(), 0

        def blocks():
            nonlocal size
            block = first
            while block:
                h.update(block)
                size += len(block)
                yield block
                if size == part_size:
                    return
                block = stream.read(min(part_size - size, engine.MIB))

        staged = archive.relay.lfs_clean(git.argv('lfs', 'clean', '--', f'{prefix}/{name}'),
                                         blocks(), env=git.env, timeout=git.timeout)
        row = {'name': name, 'size': size, 'sha256': h.hexdigest()}
        require(staged == pointer(row), 'LFS clean disagreed with relay hash')
        git.blob(f'{prefix}/{name}', staged)
        parts.append(row)
        if size < part_size:
            return parts
    require(not stream.read(1), 'archive exceeds maximum part count')
    return parts


def publish(git, prefix, manifest):
    ref = f'refs/heads/{prefix}'
    require(git.remote_tip(ref) is None, 'archive label already exists; choose a new label')
    git.blob('.gitattributes', f'{prefix}/part-* filter=lfs diff=lfs merge=lfs -text\n'.encode())
    git.blob(f'{prefix}/snapshot.json', json_bytes(manifest))
    tree = git('write-tree').decode().strip()
    tip = git('commit-tree', tree, '-m', f'Archive {prefix}').decode().strip()
    require(OID.fullmatch(tip), 'unexpected archive commit ID')
    parts = part_plan(manifest, prefix)
    for i in range(0, len(parts), 32):
        git('lfs', 'push', '--object-id', 'origin', *(p['sha256'] for p in parts[i:i + 32]))
    # A concurrent different immutable snapshot has no common parent and push refuses it.
    return push_ref(git, ref, tip)


def push_ref(git, ref, tip):
    git('push', 'origin', f'{tip}:{ref}')
    require(git.remote_tip(ref) == tip, 'archive ref did not read back at published commit')
    return tip


def fetch_manifest(git, prefix, commit):
    ref = f'refs/heads/{prefix}'
    git('fetch', '--no-tags', '--depth=1', 'origin', ref)
    require(git('rev-parse', 'FETCH_HEAD').decode().strip() == commit, 'fetch did not return the pinned commit')
    return json.loads(git('show', f'{commit}:{prefix}/snapshot.json'))


def readback(git, prefix, commit, expected=None, destination=None, fetched=None):
    manifest = fetch_manifest(git, prefix, commit) if fetched is None else fetched
    require(expected is None or manifest == expected, 'remote manifest differs from screened relay')
    parts = part_plan(manifest, prefix)
    for row in parts:
        require(git('show', f'{commit}:{prefix}/{row["name"]}') == pointer(row), 'remote LFS pointer mismatch')
    require(not any(git.object(r).exists() for r in parts), 'readback must use independent LFS storage')

    def verified_parts():
        for row in parts:
            git('lfs', 'fetch', '--include', f'{prefix}/{row["name"]}', '--exclude', '', 'origin', commit)
            local = git.object(row)
            try:
                checksummed(row, local)
                yield local
            finally:
                local.unlink(missing_ok=True)

    # The verifier feeds zstd from this iterator. At most one independent LFS
    # object remains on disk, even when the compressed chunk has many parts.
    stream = verified_parts()
    try:
        engine.verify_tar(stream, manifest['members'], destination)
    finally:
        stream.close()
    return manifest


def host_roots(shared, row):
    roots = {row['registeredRoot']}
    require(None not in roots and all(str(x).startswith('/') for x in roots), 'host needs a registered runner root')
    config = shared / 'machine.conf'
    if config.is_file():
        p = f'DEVBOX_EXTRA_ROOTS.{row["host"]}'
        values = [v.strip() for line in config.read_text().splitlines() if '=' in line for k, v in [line.split('=', 1)] if k.strip() == p]
        require(len(values) <= 1, 'ambiguous extra runner roots')
        if values:
            extra = values[0].split(',')
            require(all(re.fullmatch(r'/[A-Za-z0-9_./-]+', x) for x in extra), 'invalid extra runner roots')
            roots.update(extra)
    return sorted(roots)


def registered(shared, args):
    rows = json.loads(command(['res', 'devbox-registry']).stdout)
    exact = [r for r in rows if r['slot'] == args.slot and r['host'] == args.host and r['policy'] == 'open']
    require(len(exact) == 1, 'slot must be open and registered to requested host')
    row = exact[0]
    require(re.fullmatch(r'[a-zA-Z_][a-zA-Z_0-9.-]*', row['user']) and row['target'] == f'{row["user"]}@{args.host}', 'invalid registered SSH identity')
    return row, host_roots(shared, row)


@contextmanager
def lease(shared, args):
    row, roots = registered(shared, args)
    by = f'offroot-{uuid.uuid4().hex[:12]}'
    command(['res', 'take', args.slot, '--by', by, '--project', args.project, '--task', args.label,
             '--for', 'Owner-approved off-root archive; source is host-bound', '--pid', str(os.getpid()),
             '--cores', '2', '--mem-gib', '2', '--disk-gib', '0', '--maintenance'])
    try:
        held = json.loads(command(['res', 'slot-host', args.slot]).stdout)
        require(held['host'] == args.host and held['user'] == row['user'], 'held slot does not match registered host')
        yield row, roots
    finally:
        command(['res', 'return', args.slot, '--by', by])


class SSH:
    def __init__(self, target, timeout):
        self.base = ['ssh', '-T', '-oBatchMode=yes', '-oConnectTimeout=10', '-oServerAliveInterval=15', '-oServerAliveCountMax=4',
                     '-oForwardAgent=no', '-oGSSAPIDelegateCredentials=no', target]
        self.timeout = timeout
        self.stage = '/tmp/devbox-offroot-' + uuid.uuid4().hex

    def argv(self, shell):
        return [*self.base, shell]

    def __call__(self, shell, **opts):
        return command(self.argv(shell), timeout=self.timeout, **opts)

    def deploy(self, resume=False):
        if resume:
            # Reuse the original journal directory. Recreate it only if lost
            # (e.g. /tmp cleanup); never truncate the live write-ahead journal.
            require(re.fullmatch(r'/tmp/devbox-offroot-[a-f0-9]{32}', self.stage), 'invalid recovery scratch path')
            installer = '''import os, shutil, stat, sys, tempfile
from pathlib import Path
os.umask(0o077)
p = Path(sys.argv[1]); p.mkdir(mode=0o700, exist_ok=True)
st = p.lstat()
if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
    sys.exit(1)
with tempfile.NamedTemporaryFile(dir=p, delete=False) as f:
    shutil.copyfileobj(sys.stdin.buffer, f); f.flush(); os.fsync(f.fileno())
os.replace(f.name, p / 'devbox-offroot.py')
'''
            self(shlex.join(['python3', '-c', installer, self.stage]), data=(HERE / 'lib/devbox-offroot.py').read_bytes())
        else:
            payload = io.BytesIO()
            with tarfile.open(fileobj=payload, mode='w') as t:
                t.add(HERE / 'lib/devbox-offroot.py', arcname='devbox-offroot.py', recursive=False)
            self(f'umask 077; mkdir {self.stage} && tar -xf - -C {self.stage}', data=payload.getvalue())

    def args(self, action, request):
        return self.argv(shlex.join(['timeout', '--verbose', '-k', '10', str(self.timeout), 'python3', '-B',
                                     self.stage + '/devbox-offroot.py', action, self.stage, json_bytes(request).decode().rstrip('\n')]))

    def read(self, name, check=True):
        require(name in ('inventory.json', 'capture.json', 'delete.ndjson') or re.fullmatch(r'delete-\d{5}\.ndjson', name), 'invalid remote receipt')
        return self(shlex.join(['cat', '--', f'{self.stage}/{name}']), check=check)

    def seed_journal(self, name, raw):
        require(re.fullmatch(r'delete-\d{5}\.ndjson', name), 'invalid deletion journal name')
        # Publish a complete seed exclusively; a previous worker may still own
        # the remote journal after a transport loss.
        seed = '''import os, shutil, sys, tempfile
from pathlib import Path
path = Path(sys.argv[1]); tmp = None
try:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = f.name; shutil.copyfileobj(sys.stdin.buffer, f); f.flush(); os.fsync(f.fileno())
    os.link(tmp, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
finally:
    if tmp is not None:
        os.unlink(tmp)
'''
        self(shlex.join(['python3', '-c', seed, self.stage + '/' + name]), data=raw)

    def write_capture(self, raw):
        # A still-running worker may be reading the previous capture. Replace
        # atomically rather than truncating beneath its open file descriptor.
        temp = self.stage + '/capture-' + uuid.uuid4().hex
        self(f'umask 077; cat > {shlex.quote(temp)} && mv -f -- {shlex.quote(temp)} {shlex.quote(self.stage + "/capture.json")}', data=raw)

    def cleanup(self):
        self(shlex.join(['rm', '-rf', '--', self.stage]))


def read_capture(raw, screen_version=engine.SCREEN_VERSION):
    plan = json.loads(raw)
    require(plan.get('screenVersion') == screen_version and all(isinstance(plan.get(key), list) for key in
            ('members', 'pins', 'held', 'regenerable')), 'invalid host snapshot receipt')
    require(isinstance(plan['uncheckablePids'], list) and all(type(pid) is int and pid > 0 for pid in plan['uncheckablePids']),
            'invalid host liveness receipt')
    for row in plan['held']:
        require(set(row) in ({'path', 'reason'}, {'path', 'reason', 'rule'}) and isinstance(row['path'], str) and
                re.fullmatch(r'[a-z-]+', row['reason']) and re.fullmatch(r'[a-z-]+', row.get('rule', 'none')), 'invalid held receipt')
    for row in plan['members']:
        engine.validate_archive_member(row)
    for row in plan['regenerable']:
        public = regenerable_row(row)
        fields = set(public) | {'pin'}
        if row.get('type', 'file') == 'file':
            fields.add('sha256')
            require(SHA.fullmatch(row['sha256']), 'invalid regenerable content hash')
        require(set(row) == fields, 'invalid regenerable capture')
    return plan


def regenerable_row(row):
    name, size, rule, kind = row['path'], row['size'], row['rule'], row.get('type', 'file')
    venv_root = row.get('venvRoot')
    require(engine.safe_name(name) and not engine.protected_name(name) and rule and
            engine.retirement_rule(name, kind, venv_root) == rule and type(size) is int and size >= 0,
            'invalid regenerable manifest member')
    public = dict(path=name, size=size, rule=rule)
    if kind != 'file':
        public['type'] = kind
    if kind == 'symlink':
        require(not engine.link_rule(row['target']), 'invalid regenerable symlink target')
        public['target'] = row['target']
        if venv_root is not None:
            public['venvRoot'] = venv_root
    return public


def replace_receipt(path, value):
    # Checkpoint replacement must survive an interruption, including after push.
    tmp = path.with_name('.' + path.name + '-' + uuid.uuid4().hex)
    try:
        receipt(tmp, value)
        os.replace(tmp, path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        tmp.unlink(missing_ok=True)


@contextmanager
def output_lock(out):
    st = out.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not st.st_mode & 0o077,
            'resume requires the original private receipt directory')
    fd = os.open(out / '.ingest.lock', os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise engine.Refused('this label receipt directory is already in use') from None
        yield
    finally:
        os.close(fd)


@contextmanager
def locked_output(args, request):
    if not args.resume:
        args.out.mkdir(mode=0o700)
    with output_lock(args.out):
        path = args.out / 'request.json'
        if args.resume:
            saved = path.read_bytes()
            legacy = {k: v for k, v in request.items() if k != 'screenVersion'}
            require(saved in (json_bytes(request), json_bytes(legacy), json_bytes(dict(legacy, screenVersion='2026-12-21.1'))),
                    'resume request differs from the original label, source, approval, budget or deletion flag')
            require(not (args.out / 'delete-intent.json').exists(), 'deletion may have started; inspect its journal before any retry')
        else:
            saved = json_bytes(request)
            receipt(path, saved)
        yield saved != json_bytes(request)


def upgrade_empty_receipts(out, binding, git, prefix):
    # The previous screen may have checkpointed chunks containing only holds.
    # Replay those only if no data was published and deletion never started.
    error = 'legacy receipt has archive or deletion evidence; keep it and use a new label'
    require(not any((out / name).exists() for name in ('verified.json', 'delete-intent.json', 'delete.ndjson')), error)
    children = chunk_prefix(prefix, 0).rsplit('/', 1)[0]
    require(not git('ls-remote', '--refs', 'origin', f'refs/heads/{prefix}', f'refs/heads/{children}/*').strip(), error)
    old_request = (out / 'request.json').read_bytes()
    version = json.loads(old_request).get('screenVersion')
    legacy = out / ('prior-screen-2026-12-21.1' if version == '2026-12-21.1' else 'prior-screen')
    legacy.mkdir(mode=0o700, exist_ok=True)
    require(legacy.is_dir() and not legacy.is_symlink(), 'unsafe previous screen receipt directory')
    for root in (out / 'chunks', legacy / 'chunks'):
        if root.exists():
            require(root.is_dir() and not root.is_symlink(), error)
            for state in root.iterdir():
                require(state.is_dir() and not state.is_symlink() and re.fullmatch(r'\d{5}', state.name), error)
                require(not any(p.is_symlink() or p.name not in ('capture.json', 'prepared.json', 'checkpoint.json', 'regenerable.ndjson')
                                for p in state.iterdir()), error)
                for name in ('prepared.json', 'checkpoint.json'):
                    path = state / name
                    if path.exists():
                        saved = json.loads(path.read_bytes())
                        require(saved.get('commit') is None and saved['manifest']['members'] == [] and saved['manifest']['parts'] == [], error)
                if (state / 'capture.json').exists():
                    require(json.loads((state / 'capture.json').read_bytes())['members'] == [], error)
    if (legacy / 'request.json').exists():
        require((legacy / 'request.json').read_bytes() == old_request, error)
    else:
        receipt(legacy / 'request.json', old_request)
    for name in ('chunks', 'inventory.json', 'held.ndjson', 'liveness.json'):
        if (out / name).exists():
            require(not os.path.lexists(legacy / name), error)
            (out / name).rename(legacy / name)
    fd = os.open(legacy, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    replace_receipt(out / 'request.json', json_bytes(binding))


def chunk_ranges(rows, budget, max_files=CHUNK_FILES):
    start, size, subtree = 0, 0, None
    for i, row in enumerate(rows):
        group, _, rest = row['path'].partition('/')
        group = group if rest else None
        item = row['pin'][4]
        if i != start and (size + item > budget or i - start == max_files or
                           group != subtree and (size >= budget // 2 or i - start >= max_files // 2)):
            yield start, i
            start, size = i, 0
        size += item
        subtree = group
    if len(rows) > start:
        yield start, len(rows)


def diagnostic(file, message):
    # The SSH subprocess holds this same append-mode descriptor for remote stderr.
    file.write((message + '\n').encode())
    file.flush()


def check_host_exit(rc, timeout, operation, log):
    if rc:
        description = (f'{operation} timed out after {timeout}s (exit {rc})' if rc == 124 else
                       f'{operation} stopped (exit {rc})')
        diagnostic(log, description)
        raise engine.Refused(description + '; see host-snapshot.log')


def inventory_remote(ssh, request, log):
    diagnostic(log, f'inventory start timeoutSeconds={ssh.timeout}')
    try:
        with subprocess.Popen(ssh.args('scan', request), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log) as proc:
            try:
                rc = proc.wait(timeout=ssh.timeout + 30)
            except subprocess.TimeoutExpired:
                proc.kill()
                raise
    except subprocess.TimeoutExpired:
        diagnostic(log, f'inventory SSH watchdog timed out after {ssh.timeout + 30}s')
        raise engine.Refused('inventory timed out; see host-snapshot.log') from None
    check_host_exit(rc, ssh.timeout, 'inventory', log)
    raw = ssh.read('inventory.json').stdout
    diagnostic(log, f'inventory complete candidateFiles={len(json.loads(raw)["candidates"])}')
    return raw


def capture_stream(ssh, request, log, consume):
    chunk = request.get('chunk', 'all')
    diagnostic(log, f'relay start chunk={chunk} timeoutSeconds={ssh.timeout}')
    proc = subprocess.Popen(ssh.args('snapshot', request), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=log)
    expired = threading.Event()

    def stop():
        if proc.poll() is None:
            expired.set()
            diagnostic(log, f'capture chunk={chunk} SSH watchdog timed out after {ssh.timeout + 30}s')
            proc.kill()

    timer = threading.Timer(ssh.timeout + 30, stop)
    timer.start()
    try:
        output = consume(proc.stdout)
        try:
            rc = proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            diagnostic(log, f'capture chunk={chunk} timed out waiting for SSH exit after EOF')
            raise engine.Refused(f'capture chunk={chunk} timed out; see host-snapshot.log') from None
        require(not expired.is_set(), f'capture chunk={chunk} SSH watchdog timed out; see host-snapshot.log')
        check_host_exit(rc, ssh.timeout, f'capture chunk={chunk}', log)
        return output, ssh.read('capture.json').stdout
    except BaseException:
        diagnostic(log, f'relay failed chunk={chunk}')
        raise
    finally:
        timer.cancel()
        timer.join()
        proc.stdout.close()
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=20)


def validate_chunk(capture, plan, rows):
    require(capture['source'] == plan['source'] and capture['root'] == plan['root'], 'chunk source identity mismatch')
    wanted = {r['path']: r for r in rows}
    for member, pin in zip(capture['members'], capture['pins'], strict=True):
        kind = member.get('type', 'file')
        expected = wanted.pop(member['path'], {})
        require(expected.get('pin') == pin and kind == engine.member_type(pin[3]) and pin[7] == 1 and
                engine.retirement_rule(member['path'], kind, expected.get('venvRoot')) is None and
                member['size'] == (0 if kind == 'symlink' else pin[4]), 'chunk member identity mismatch')
    for row in capture['regenerable']:
        expected = wanted.pop(row['path'], {})
        pin = row['pin']
        require(expected.get('pin') == pin and row.get('venvRoot') == expected.get('venvRoot') and row['size'] == pin[4] and
                pin[7] == 1 and row.get('type', 'file') == engine.member_type(pin[3]), 'chunk regenerable identity mismatch')
    for held in capture['held']:
        require(wanted.pop(held['path'], None) is not None, 'unexpected held chunk member')
    require(not wanted, 'chunk omitted a planned path')


def chunk_prefix(prefix, number):
    return prefix.replace('offroot/', 'offroot-chunks/', 1) + f'/{number:05d}'


def ingest_chunk(ssh, request, root_plan, rows, prefix, state, scratch, log):
    state.mkdir(mode=0o700, exist_ok=True)
    raw_path, pending, done = (state / name for name in ('capture.json', 'prepared.json', 'checkpoint.json'))
    # Each writer/readback cache only lives for one chunk; completed chunks are never pushed again.
    with tempfile.TemporaryDirectory(prefix='chunk-', dir=scratch) as temp:
        area = Path(temp)
        writer = Git(area / 'relay', ssh.timeout)
        tip = writer.remote_tip(f'refs/heads/{prefix}')
        if tip is not None or done.exists():
            require(pending.exists() and raw_path.exists(), 'existing chunk has no matching local preparation receipt')
            saved, raw = json.loads(pending.read_bytes()), raw_path.read_bytes()
            require(saved['captureSha256'] == hashlib.sha256(raw).hexdigest(), 'chunk capture receipt changed')
            capture = read_capture(raw)
            validate_chunk(capture, root_plan, rows)
            manifest = saved['manifest']
            require(manifest['members'] == capture['members'] and manifest['inventorySha256'] == request['inventorySha256'] and
                    manifest['range'] == request['range'] and manifest['prefix'] == prefix, 'chunk preparation receipt changed')
            if done.exists():
                checkpoint = json.loads(done.read_bytes())
                require(checkpoint == dict(saved, commit=tip), 'verified chunk ref or receipt changed')
                diagnostic(log, f'resumed verified chunk={request["chunk"]}; no capture or upload')
                return checkpoint, capture
            require(tip is not None and manifest['members'], 'missing published chunk')
            diagnostic(log, f'recovering published chunk={request["chunk"]} by independent readback; no upload')
        else:
            parts, raw = capture_stream(ssh, request, log, lambda stream: split(writer, stream, prefix))
            capture = read_capture(raw)
            validate_chunk(capture, root_plan, rows)
            manifest = dict(schema=1, prefix=prefix, parts=parts if capture['members'] else [], members=capture['members'],
                            inventorySha256=request['inventorySha256'], range=request['range'])
            saved = dict(manifest=manifest, captureSha256=hashlib.sha256(raw).hexdigest())
            for part in parts:
                checksummed(part, writer.object(part))
            engine.verify_tar([writer.object(part) for part in parts], capture['members'])
            replace_receipt(raw_path, raw)
            replace_receipt(pending, json_bytes(saved))
            if capture['members']:
                diagnostic(log, f'publishing chunk={request["chunk"]} parts={len(parts)}')
                tip = publish(writer, prefix, manifest)
        if tip is not None:
            diagnostic(log, f'independent readback chunk={request["chunk"]}')
            readback(Git(area / 'readback', ssh.timeout), prefix, tip, manifest)
            # This clone is private to one chunk. The verified remote copy is independent.
            try:
                writer('lfs', 'prune', '--verify-remote')
            except (engine.Refused, subprocess.TimeoutExpired):
                diagnostic(log, 'writer cache prune deferred to private scratch cleanup')
        shutil.rmtree(writer.folder)
        checkpoint = dict(saved, commit=tip)
        replace_receipt(done, json_bytes(checkpoint))
        diagnostic(log, f'checkpoint complete chunk={request["chunk"]} files={len(capture["members"])}')
        return checkpoint, capture


def regenerable_bytes(capture):
    return b''.join(json_bytes(regenerable_row(row)) for row in capture['regenerable'])


def regenerable_path(prefix, index):
    return f'{prefix}/regenerable/{index:05d}.ndjson'


def read_regenerable(git, prefix, tip, catalog):
    seen = set()
    previous = -1
    for entry in catalog:
        index = entry['index']
        require(type(index) is int and previous < index < 100000 and SHA.fullmatch(entry['sha256']), 'invalid regenerable receipt')
        previous = index
        raw = git('show', f'{tip}:{regenerable_path(prefix, index)}')
        require(hashlib.sha256(raw).hexdigest() == entry['sha256'], 'regenerable manifest SHA-256 mismatch')
        rows = [regenerable_row(json.loads(line)) for line in raw.splitlines()]
        require(rows and raw == b''.join(map(json_bytes, rows)) and len(rows) == entry['count'] and
                sum(row['size'] for row in rows) == entry['bytes'], 'regenerable manifest differs from index')
        for row in rows:
            require(row['path'] not in seen, 'duplicate regenerable path')
            seen.add(row['path'])
        yield index, raw


def publish_final(git, reader, prefix, manifest, chunks):
    ref = f'refs/heads/{prefix}'
    tip = git.remote_tip(ref)
    states = {index: state for index, state, _ in chunks}
    if tip is None:
        git.blob(f'{prefix}/snapshot.json', json_bytes(manifest))
        for entry in manifest['regenerable']:
            index = entry['index']
            raw = (states[index] / 'regenerable.ndjson').read_bytes()
            require(hashlib.sha256(raw).hexdigest() == entry['sha256'], 'local regenerable manifest changed')
            git.blob(regenerable_path(prefix, index), raw)
        tree = git('write-tree').decode().strip()
        tip = git('commit-tree', tree, '-m', f'Complete {prefix}').decode().strip()
        require(OID.fullmatch(tip), 'unexpected archive commit ID')
        push_ref(git, ref, tip)
    require(fetch_manifest(reader, prefix, tip) == manifest, 'final archive label differs from this inventory')
    for index, raw in read_regenerable(reader, prefix, tip, manifest['regenerable']):
        require((states[index] / 'regenerable.ndjson').read_bytes() == raw, 'independent regenerable readback differs from capture')
    return tip


def deletion_scope(raw, checkpoint, regen, screen):
    require(hashlib.sha256(raw).hexdigest() == checkpoint['captureSha256'], 'deletion receipt changed')
    capture = read_capture(raw, screen)
    require(capture['members'] == checkpoint['manifest']['members'] and
            bool(capture['members']) == (checkpoint['commit'] is not None), 'archive deletion scope changed')
    require((not capture['regenerable'] and regen is None) or
            (regen is not None and hashlib.sha256(regenerable_bytes(capture)).hexdigest() == regen['sha256']),
            'regenerable deletion scope differs from independently verified manifest')
    return capture


def run_retirement(ssh, request, state, index, raw, resume):
    name = f'delete-{index:05d}.ndjson'
    local = state / 'delete.ndjson'
    replay_state = state / 'delete-replay.json'
    with engine.deletion_step('.', f'chunk-{index:05d}-transport'):
        if resume:
            saved = local.read_bytes() if local.exists() else b''
            remote = ssh.read(name, check=False)
            if remote.returncode == 0:
                require(remote.stdout.startswith(saved), 'remote deletion journal differs from its local checkpoint')
            elif remote.returncode == 1:
                # Older workers never changed directory modes. New workers may
                # have journaled a chmod after the last local copy. Do not
                # replay an unknown loss of the authoritative remote journal.
                if replay_state.exists():
                    expected = json.loads(replay_state.read_bytes())['syncedSha256']
                    require(saved and expected == hashlib.sha256(saved).hexdigest(),
                            'authoritative journal lost; cannot prove directory modes')
                if saved:
                    ssh.seed_journal(name, saved)
            else:
                raise OSError(errno.EIO, 'journal transport failed')
        ssh.write_capture(raw)
        replace_receipt(replay_state, json_bytes(dict(syncedSha256=None)))
        result = None
        try:
            result = command(ssh.args('retire', request), timeout=ssh.timeout + 30, check=False)
            if result.stderr:
                with (state / 'delete-host.log').open('ab') as logs:
                    logs.write(result.stderr)
        except subprocess.TimeoutExpired:
            raise OSError(errno.ETIMEDOUT, 'retirement timeout') from None
        finally:
            remote = ssh.read(name, check=False)
            if remote.returncode == 0:
                # A killed writer can leave a torn final line. Do not seal it
                # locally; the host validates and discards it during replay.
                end = remote.stdout.rfind(b'\n') + 1
                saved = remote.stdout[:end]
                replace_receipt(local, saved)
                if result is not None and result.returncode in (0, 1) and end == len(remote.stdout) and saved:
                    replace_receipt(replay_state, json_bytes(dict(syncedSha256=hashlib.sha256(saved).hexdigest())))
        if result.returncode:
            for line in reversed(result.stderr.decode(errors='replace').splitlines()):
                if re.fullmatch(r'delete path=".*" operation=[a-z0-9-]+ errno=[A-Z0-9]+(?:: [^\r\n]*)?', line):
                    raise engine.Refused(line)
            raise OSError(errno.ETIMEDOUT if result.returncode in (124, 137) else errno.EIO, 'retirement stopped')
        require(remote.returncode == 0, 'deletion journal readback failed')
    return [json.loads(line) for line in local.read_bytes().splitlines()]


def delete_chunks(args, shared, roots, request, ssh, prefix, commit, target, chunks, regenerable_catalog,
                  *, resume=False, screen=engine.SCREEN_VERSION):
    require(registered(shared, args)[1] == roots, 'runner boundary changed before deletion')
    if not resume:
        require(args.delete_after_verify, 'deletion not approved')
        receipt(args.out / 'delete-intent.json', json_bytes(dict(commit=commit, host=args.host, scratch=str(ssh.stage))))
    regen_by_chunk = {entry['index']: entry for entry in regenerable_catalog}
    archived, rebuildable = 0, 0
    combined = args.out / 'delete.ndjson'
    # Rebuild only from independently read back per-chunk journals. Preserve
    # the prior combined journal if this attempt itself is interrupted.
    tmp = combined.with_name('.delete-' + uuid.uuid4().hex)
    try:
        with tmp.open('x') as summary:
            engine.journal(summary, state='start', commit=commit)
            for index, state, checkpoint in chunks:
                regen = regen_by_chunk.get(index)
                if checkpoint['commit'] is None and regen is None:
                    continue
                capture_sha = checkpoint['captureSha256']
                raw = (state / 'capture.json').read_bytes()
                capture = deletion_scope(raw, checkpoint, regen, screen)
                events = run_retirement(ssh, {**request, 'commit': commit, 'captureSha256': capture_sha,
                                              'deleteAfterVerify': True, 'deleteJournal': f'delete-{index:05d}.ndjson'},
                                        state, index, raw, resume)
                expected = sorted((r['path'], kind) for key, kind in [('members', 'archive'), ('regenerable', 'regenerable')] for r in capture[key])
                actual = sorted((e['path'], e['kind']) for e in events if e['state'] == 'absent')
                with engine.deletion_step('.', f'chunk-{index:05d}-readback'):
                    require(events and events[0].get('commit') == commit and events[0].get('captureSha256') == capture_sha and
                            events[-1] == {'state': 'complete', 'count': len(expected)} and actual == expected, 'deletion readback incomplete')
                for event in events[1:-1]:
                    summary.write(json_bytes(event).decode())
                archived += len(capture['members'])
                rebuildable += len(capture['regenerable'])
            engine.journal(summary, state='complete', count=archived + rebuildable)
        os.replace(tmp, combined)
        fd = os.open(combined.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        tmp.unlink(missing_ok=True)
    index_verified(shared, args.out / 'deleted.json', dict(kind='offroot-deleted', host=args.host, ownerProject=args.project,
                   project=args.project, archiveCommit=commit, archiveRef=f'refs/heads/{prefix}', target=target,
                   memberCount=archived, regenerableCount=rebuildable, journal=str(combined), at=now()))
    print(f'deleted and verified absent: {archived} archived + {rebuildable} regenerable files')


def indexed_parts(prefix, chunks):
    parts = []
    for index, _, checkpoint in chunks:
        for part in checkpoint['manifest']['parts']:
            child = chunk_prefix(prefix, index)
            parts.append(dict(part, name=f'part-{len(parts):04d}', repositoryPath=f'{child}/{part["name"]}',
                              archiveRef=f'refs/heads/{child}', archiveCommit=checkpoint['commit']))
    return parts


def index_verified(shared, destination, record):
    directory = shared / 'archive'
    directory.mkdir(mode=0o700, exist_ok=True)
    require(not directory.is_symlink(), 'unsafe archive ledger directory')
    lock = os.open(directory / '.offroot-index.lock', os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = directory / 'index.ndjson'
        old = []
        if path.exists():
            ref = json_bytes(record['archiveRef']).strip()
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as index:
                for line in index:
                    if ref in line:
                        row = json.loads(line)
                        if row.get('kind') == record['kind'] and row.get('archiveRef') == record['archiveRef']:
                            old.append(row)
        require(not old or old == [dict(record, at=old[0]['at'])], 'archive label conflicts with the verified index')
        indexed = old[0] if old else record
        if destination.exists():
            require(old and destination.read_bytes() == json_bytes(indexed), 'final verification receipt changed')
        else:
            if not old:
                archive.append(shared, [indexed])
            replace_receipt(destination, json_bytes(indexed))
    finally:
        os.close(lock)


def ingest(args, shared):
    require(args.approval.strip() and all(c.isprintable() for c in args.approval) and len(args.approval) <= 200, 'provide the scoped owner decision reference')
    require(args.path.startswith(('/', '~/')), 'use an explicit source path, not a glob')
    prefix = stamp(args)
    binding = dict(schema=2, host=args.host, ownerProject=args.project, label=args.label, source=args.path,
                   approval=args.approval, chunkGiB=args.chunk_gib, deleteAfterVerify=args.delete_after_verify,
                   screenVersion=engine.SCREEN_VERSION)
    with archive.relay.relay_slot(shared), locked_output(args, binding) as legacy, tempfile.TemporaryDirectory(prefix='offroot-relay-', dir=args.scratch) as temp, lease(shared, args) as (row, roots):
        scratch = Path(temp)
        ssh = SSH(row['target'], args.timeout_min * 60)
        git = Git(scratch / 'final', ssh.timeout)
        require(args.resume or git.remote_tip(f'refs/heads/{prefix}') is None, 'archive label already exists; use its original resume directory or choose a new label')
        if legacy:
            upgrade_empty_receipts(args.out, binding, git, prefix)
        request = {'source': args.path, 'roots': roots}
        keep_stage = False
        ssh.deploy()
        try:
            with (args.out / 'host-snapshot.log').open('ab', buffering=0) as log:
                raw = inventory_remote(ssh, request, log)
                plan_path = args.out / 'inventory.json'
                if plan_path.exists():
                    require(plan_path.read_bytes() == raw, 'source inventory changed; keep the partial label and start a new label')
                else:
                    replace_receipt(plan_path, raw)
                plan = json.loads(raw)
                inventory_sha = hashlib.sha256(raw).hexdigest()
                rows = plan['candidates']
                holds = list(plan['held'])
                unchecked, chunks, catalog, rebuildable = set(), [], [], []
                root = args.out / 'chunks'
                root.mkdir(mode=0o700, exist_ok=True)
                for index, (lo, hi) in enumerate(chunk_ranges(rows, args.chunk_gib * GIB)):
                    require(index < 100000, 'too many chunks in archive')
                    state = root / f'{index:05d}'
                    child = chunk_prefix(prefix, index)
                    checkpoint, capture = ingest_chunk(ssh, {**request, 'chunk': index, 'range': [lo, hi], 'inventorySha256': inventory_sha},
                                                        plan, rows[lo:hi], child, state, scratch, log)
                    chunks.append((index, state, checkpoint))
                    holds.extend(capture['held'])
                    unchecked.update(capture['uncheckablePids'])
                    if checkpoint['commit'] is not None:
                        catalog.append(dict(index=index, commit=checkpoint['commit'], count=len(capture['members']),
                                            bytes=sum(r['size'] for r in capture['members'])))
                    if capture['regenerable']:
                        manifest_bytes = regenerable_bytes(capture)
                        replace_receipt(state / 'regenerable.ndjson', manifest_bytes)
                        rebuildable.append(dict(index=index, count=len(capture['regenerable']),
                                                bytes=sum(r['size'] for r in capture['regenerable']),
                                                sha256=hashlib.sha256(manifest_bytes).hexdigest()))
                replace_receipt(args.out / 'held.ndjson', b''.join(json_bytes(r) for r in holds))
                replace_receipt(args.out / 'liveness.json', json_bytes(dict(uncheckablePids=sorted(unchecked))))
                require(catalog or rebuildable, 'no screened archive or regenerable members; see held.ndjson')
                require(inventory_remote(ssh, request, log) == raw, 'source inventory changed during capture; no final archive was sealed')
            manifest = dict(schema=2, prefix=prefix, host=args.host, ownerProject=args.project, label=args.label,
                            inventorySha256=inventory_sha, chunks=catalog, regenerable=rebuildable,
                            screenVersion=engine.SCREEN_VERSION)
            commit = publish_final(git, Git(scratch / 'final-readback', ssh.timeout), prefix, manifest, chunks)
            record = dict(kind='verified-offroot-lfs', host=args.host, project=args.project, ownerProject=args.project,
                          approval=args.approval, target=plan['source'], archiveRef=f'refs/heads/{prefix}', archiveCommit=commit,
                          repositoryPath=prefix, origin=archive.ORIGIN, snapshotChunks=catalog, snapshotParts=indexed_parts(prefix, chunks),
                          memberCount=sum(r['count'] for r in catalog), heldCount=len(holds), inventorySha256=inventory_sha,
                          regenerableCount=sum(r['count'] for r in rebuildable), regenerableBytes=sum(r['bytes'] for r in rebuildable),
                          regenerableManifests=[dict(r, repositoryPath=regenerable_path(prefix, r['index'])) for r in rebuildable],
                          verification='independent ref, LFS and manifest SHA-256, tar file hashes and exact symlink targets', at=now())
            index_verified(shared, args.out / 'verified.json', record)
            print(f'verified {commit} {prefix} files={record["memberCount"]} regenerable={record["regenerableCount"]} held={record["heldCount"]}', flush=True)
            if unchecked:
                print('some SSH-user processes were not checkable; see liveness.json', file=sys.stderr)
            if args.delete_after_verify:
                keep_stage = True
                delete_chunks(args, shared, roots, request, ssh, prefix, commit, plan['source'], chunks, rebuildable)
                keep_stage = False
            print(f'held paths: {args.out / "held.ndjson"}')
        finally:
            if not keep_stage or not (args.out / 'delete-intent.json').exists():
                ssh.cleanup()


def sealed_deletion(args, shared, scratch):
    # No new inventory: already retired members are intentionally absent.
    # Rebind local capture pins to the original inventory and the verified,
    # immutable remote manifests before giving the host any delete request.
    out, prefix = args.out, stamp(args)
    request = json.loads((out / 'request.json').read_bytes())
    require(request.get('schema') == 2 and request['host'] == args.host and request['ownerProject'] == args.project and
            request['label'] == args.label and request['deleteAfterVerify'] is True and
            request['screenVersion'] in ('2026-12-21.1', engine.SCREEN_VERSION) and 1 <= request['chunkGiB'] <= 16,
            'resume-delete requires the original approved deletion request')
    intent = json.loads((out / 'delete-intent.json').read_bytes())
    require(intent['host'] == args.host and intent['commit'] == args.commit and
            re.fullmatch(r'/tmp/devbox-offroot-[a-f0-9]{32}', intent['scratch']), 'deletion intent binding differs')
    record = json.loads((out / 'verified.json').read_bytes())
    require(record['kind'] == 'verified-offroot-lfs' and record['archiveCommit'] == args.commit and record['host'] == args.host and
            record['ownerProject'] == args.project and record['archiveRef'] == 'refs/heads/' + prefix and
            record['approval'] == request['approval'] and record['origin'] == archive.ORIGIN, 'verified index binding differs')
    index_verified(shared, out / 'verified.json', record)
    git = Git(scratch / 'sealed', args.timeout_min * 60)
    final = fetch_manifest(git, prefix, args.commit)
    require(final['schema'] == 2 and final['prefix'] == prefix and final['ownerProject'] == args.project and
            final['host'] == args.host and final['label'] == args.label and final['screenVersion'] == request['screenVersion'] and
            final['chunks'] == record['snapshotChunks'] and final['inventorySha256'] == record['inventorySha256'] and
            [dict(r, repositoryPath=regenerable_path(prefix, r['index'])) for r in final['regenerable']] ==
            record['regenerableManifests'], 'final manifest differs from verified index')
    raw = (out / 'inventory.json').read_bytes()
    require(hashlib.sha256(raw).hexdigest() == final['inventorySha256'], 'approved inventory changed')
    plan = json.loads(raw)
    require(plan['source'] == record['target'], 'approved source changed')
    catalog = {r['index']: r for r in final['chunks']}
    rebuildable = dict(read_regenerable(git, prefix, args.commit, final['regenerable']))
    regen = {r['index']: r for r in final['regenerable']}
    chunks = []
    rows = plan['candidates']
    for index, (lo, hi) in enumerate(chunk_ranges(rows, request['chunkGiB'] * GIB)):
        state = out / 'chunks' / f'{index:05d}'
        checkpoint = json.loads((state / 'checkpoint.json').read_bytes())
        capture = deletion_scope((state / 'capture.json').read_bytes(), checkpoint, regen.get(index), request['screenVersion'])
        validate_chunk(capture, plan, rows[lo:hi])
        remote = catalog.pop(index, None)
        require(checkpoint['commit'] == (remote and remote['commit']) and
                regenerable_bytes(capture) == rebuildable.pop(index, b''), 'sealed chunk scope differs')
        if remote:
            child = chunk_prefix(prefix, index)
            require(fetch_manifest(git, child, remote['commit']) == checkpoint['manifest'], 'sealed chunk manifest differs')
        chunks.append((index, state, checkpoint))
    require(not catalog and not rebuildable and indexed_parts(prefix, chunks) == record['snapshotParts'], 'incomplete sealed chunk coverage')
    return request, intent, chunks, final['regenerable'], record['target']


def resume_delete(args, shared):
    require(OID.fullmatch(args.commit), 'resume-delete requires the indexed 40-digit archive commit')
    with archive.relay.relay_slot(shared), output_lock(args.out), tempfile.TemporaryDirectory(prefix='offroot-retirement-', dir=args.scratch) as temp:
        request, intent, chunks, regen, target = sealed_deletion(args, shared, Path(temp))
        with lease(shared, args) as (row, roots):
            ssh = SSH(row['target'], args.timeout_min * 60)
            ssh.stage = intent['scratch']
            ssh.deploy(resume=True)
            delete_chunks(args, shared, roots, {'source': request['source'], 'roots': roots}, ssh, stamp(args),
                          args.commit, target, chunks, regen, resume=True, screen=request['screenVersion'])
            ssh.cleanup()


def verify_snapshot(args, scratch, destination=None):
    require(OID.fullmatch(args.commit), 'readback requires the indexed 40-digit archive commit')
    prefix = stamp(args)
    timeout = args.timeout_min * 60
    reader = Git(scratch / 'fetch', timeout)
    manifest = fetch_manifest(reader, prefix, args.commit)
    if manifest.get('schema') != 2:
        readback(reader, prefix, args.commit, destination=destination, fetched=manifest)
        return len(manifest['members'])
    require(manifest['prefix'] == prefix and SHA.fullmatch(manifest['inventorySha256']), 'invalid final archive manifest')
    rebuildable = manifest.get('regenerable', [])
    for _ in read_regenerable(reader, prefix, args.commit, rebuildable):
        pass
    count, previous = 0, -1
    for chunk in manifest['chunks']:
        index = chunk['index']
        require(type(index) is int and previous < index < 100000 and OID.fullmatch(chunk['commit']), 'invalid chunk identity')
        previous = index
        with tempfile.TemporaryDirectory(prefix='chunk-', dir=scratch) as chunk_tmp:
            child = chunk_prefix(prefix, index)
            git = Git(Path(chunk_tmp) / 'fetch', timeout)
            part = fetch_manifest(git, child, chunk['commit'])
            require(part['inventorySha256'] == manifest['inventorySha256'] and len(part['members']) == chunk['count'] and
                    sum(r['size'] for r in part['members']) == chunk['bytes'], 'chunk does not match final archive manifest')
            readback(git, child, chunk['commit'], destination=destination, fetched=part)
        count += chunk['count']
    require(count > 0 or rebuildable, 'empty final archive manifest')
    return count


def verify(args):
    with tempfile.TemporaryDirectory(prefix='offroot-verify-', dir=args.scratch) as temp:
        count = verify_snapshot(args, Path(temp))
    print(f'verified {count} files at {args.commit} without extracting members')


def restore(args):
    require(not os.path.lexists(args.out), 'restore output already exists')
    with tempfile.TemporaryDirectory(prefix='offroot-readback-', dir=args.scratch) as temp, tempfile.TemporaryDirectory(prefix='.offroot-restore-', dir=args.out.parent) as staged:
        extracted = Path(staged) / 'files'
        extracted.mkdir(mode=0o700)
        count = verify_snapshot(args, Path(temp), extracted)
        require(not os.path.lexists(args.out), 'restore output appeared during verification')
        # mkdir is exclusive; it is only published after all files are verified.
        args.out.mkdir(mode=0o700)
        for entry in extracted.iterdir():
            os.rename(entry, args.out / entry.name)
        print(f'restored and verified {count} files at {args.out}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    for action in ('ingest', 'verify', 'restore', 'resume-delete'):
        p = commands.add_parser(action)
        for name in ('host', 'project', 'label'):
            p.add_argument(f'--{name}', required=True)
        if action != 'verify':
            p.add_argument('--out', required=True, type=Path, help='private receipt directory (same directory on --resume) or fresh restore destination')
        p.add_argument('--scratch', type=Path, help='mini scratch filesystem for one compressed chunk')
        p.add_argument('--timeout-min', type=int, default=60, help='wall limit per host capture chunk and Git operation (default: 60)')
        if action == 'ingest':
            p.add_argument('--slot', required=True)
            p.add_argument('--path', required=True)
            p.add_argument('--approval', required=True, help='owner decision reference covering the exact host/path and any deletion')
            p.add_argument('--delete-after-verify', action='store_true')
            p.add_argument('--resume', action='store_true', help='continue this label using its original --out directory')
            p.add_argument('--chunk-gib', type=int, default=2, choices=range(1, 17), metavar='1..16', help='target input GiB per chunk (default: 2; individual files stay whole)')
        else:
            p.add_argument('--commit', required=True)
        if action == 'resume-delete':
            p.add_argument('--slot', required=True, help='open slot on the original registered host')
    args = parser.parse_args()
    valid(args)
    require(1 <= args.timeout_min <= 720, 'timeout must be between 1 and 720 minutes')
    if args.action != 'verify':
        args.out = args.out.absolute()
        require(args.out.parent.resolve() == args.out.parent, 'output parent must be canonical')
    if args.scratch is not None:
        args.scratch = args.scratch.resolve(strict=True)
        require(args.scratch.is_dir(), 'scratch must be a directory')
    os.umask(0o077)
    shared = Path(os.environ.get('RES_DIR') or os.environ.get('RULES_SHARED') or Path.home() / '.claude/orchestrator/_shared').resolve()
    os.environ['RES_DIR'] = str(shared)
    if args.action == 'ingest':
        ingest(args, shared)
    elif args.action == 'resume-delete':
        with engine.deletion_step('.', 'resume-delete'):
            resume_delete(args, shared)
    else:
        with archive.relay.relay_slot(shared):
            (verify if args.action == 'verify' else restore)(args)


if __name__ == '__main__':
    def stop(_sig, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        main()
    except (ValueError, OSError, RuntimeError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        print(f'off-root archive stopped: {error if isinstance(error, (engine.Refused, archive.relay.RelayBusy)) else type(error).__name__}', file=sys.stderr)
        sys.exit(1)
