#!/usr/bin/env python3
"""Publish oldest closed devbox run evidence to the private Codebase LFS archive."""
import argparse
import base64
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import importlib.util
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import select
import shlex
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import uuid
from io import BytesIO

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from lib.devbox_archive_waiters import YIELDED, browser_waiting

_relay_spec = importlib.util.spec_from_file_location('devbox_archive_relay', HERE/'lib/devbox_archive_relay.py')
relay = importlib.util.module_from_spec(_relay_spec)
_relay_spec.loader.exec_module(relay)
REMOTE = '\n'.join((HERE/'lib'/name).read_text() for name in ('devbox_slot_edit_store.py', 'devbox_nested_usage.py')) + '\n' + (HERE/'lib/devbox-archive-remote.py').read_text()
REF = 'refs/heads/runs'
ORIGIN = 'git@code.byted.org:wangsiyu.chris/devbox-archive.git'
URL = 'https://code.byted.org/wangsiyu.chris/devbox-archive'
LFS = re.compile(r'version https://git-lfs.github.com/spec/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)\n')
UID = re.compile(r'/runs/([a-f0-9-]{36})(?:/|$)')
RUN_ID = re.compile(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
GIB = 2 ** 30

# Bump the revision or any listed screening rule and previously held runs are
# eligible for screening again (the local held cache records this version).
SCREEN_RULE_REVISION = '2026-12-23.1'
SCREEN_RULE_FILES = (
    'lib/devbox-archive-screen.mjs',
    'lib/log-redaction.mjs',
    'lib/devbox-transfer-check.mjs',
    'lib/nightly-audit.mjs',
    'lib/private-key-blocks.mjs',
    'lib/credential-labels.mjs',
    'lib/build-log-findings.mjs',
    'lib/xml-log-findings.mjs',
    'lib/properties-log-findings.mjs',
)


def screen_version():
    digest = hashlib.sha256(SCREEN_RULE_REVISION.encode())
    for name in SCREEN_RULE_FILES:
        try:
            digest.update((HERE/name).read_bytes())
        except OSError:
            digest.update(b'missing')
        digest.update(b'\0')
    return digest.hexdigest()


class ArchivePause(BaseException):
    def __init__(self, code):
        self.code = code


class ArchiveControl:
    shared = host = None
    stopping = publishing = yielding = False
    next_probe = 0

    def checkpoint(self):
        if self.publishing:
            return
        if self.stopping:
            raise ArchivePause(130)
        now = time.monotonic()
        if self.host and now >= self.next_probe and not self.yielding:
            self.next_probe = now + 5
            if browser_waiting(self.shared, self.host):
                self.yielding = True
        if self.yielding:
            raise ArchivePause(YIELDED)

    def begin_publish(self):
        # Force a fresh check at the last cancellable point.
        self.next_probe = 0
        self.checkpoint()
        self.publishing = True

    def finish_publish(self):
        self.publishing = False
        self.next_probe = 0
        self.checkpoint()


control = ArchiveControl()


class ArchiveCommandError(RuntimeError):
    def __init__(self, program, result):
        self.returncode = result.returncode
        hint = re.search(rb'^cold archive source operation refused: (busy|missing-source|permission|source-changed|source-not-cold|invalid-source|io-error)$', result.stderr, re.M)
        self.reason = hint[1].decode() if program == 'ssh' and hint else None
        detail = f'; {self.reason}' if self.reason else ''
        super().__init__(f'{program} operation failed (exit {self.returncode}{detail})')


def command(args, *, out=None, payload=None, env=None, timeout=600, check=True, cleanup=False):
    if control.publishing or cleanup:
        result = subprocess.run(args, input=payload, stdin=subprocess.DEVNULL if payload is None else None,
                                stdout=out or subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=timeout)
    else:
        control.checkpoint()
        deadline = time.monotonic() + timeout
        with subprocess.Popen(args, stdin=subprocess.DEVNULL if payload is None else subprocess.PIPE,
                              stdout=out or subprocess.PIPE, stderr=subprocess.PIPE, env=env) as proc:
            try:
                while True:
                    control.checkpoint()
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(args, timeout)
                    try:
                        stdout, stderr = proc.communicate(input=payload, timeout=min(remaining, 1))
                        break
                    except subprocess.TimeoutExpired:
                        payload = None  # communicate retains partially written input across retries.
            finally:
                if proc.poll() is None:
                    proc.kill()
        result = subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)
    if check and result.returncode:
        raise ArchiveCommandError(Path(args[0]).name, result)
    return result


def active_refs(shared):
    refs = set()
    for directory in ('devbox-run-holds', 'devbox-cleanup-pending', 'devbox-reservations', 'devbox-readbacks', 'devbox-leases'):
        p = shared/directory
        if not p.is_dir():
            continue
        for item in p.glob('*.json'):
            if item.is_symlink():
                raise RuntimeError('unsafe hold input')
            try:
                if directory == 'devbox-run-holds' and not (shared/'locks'/f'{item.stem}.d').is_dir():
                    continue
                if item.stat().st_size > 1024 * 1024:
                    raise RuntimeError('oversized hold input')
                data = json.loads(item.read_text())
            except FileNotFoundError:
                continue
            for match in UID.finditer(json.dumps(data).replace('"', '/')):
                refs.add(match.group(1))
            if isinstance(data, dict):
                for key in ('run', 'runId', 'ownerRun'):
                    if re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', str(data.get(key))):
                        refs.add(data[key])
    return sorted(refs)


def append(shared, rows):
    if not rows:
        return
    fd = os.open(shared/'archive/index.ndjson', os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_mode & 0o022:
            raise RuntimeError('unsafe archive index')
        # Concurrent host writers serialize their row batches on the index
        # itself; readers take the matching shared lock.
        fcntl.flock(fd, fcntl.LOCK_EX)
        for row in rows:
            raw = (json.dumps(row, separators=(',', ':')) + '\n').encode()
            if os.write(fd, raw) != len(raw):
                raise RuntimeError('short archive index append')
        os.fsync(fd)
        d = os.open(shared/'archive', os.O_RDONLY)
        try:
            os.fsync(d)
        finally:
            os.close(d)
    finally:
        os.close(fd)


def screen_members(node, members):
    module = HERE/'lib/devbox-archive-screen.mjs'
    payload = [{'log': name.endswith('.log'), 'data': base64.b64encode(data).decode()} for name, data in members]
    try:
        result = command([node, str(module)], payload=json.dumps(payload).encode(), timeout=45)
    except (RuntimeError, subprocess.TimeoutExpired):
        # The scanner isolates each member. If its controller dies, the whole unproven batch stays local.
        return {name for name, _ in members}
    held = json.loads(result.stdout)
    if not isinstance(held, list) or not all(type(i) is int and 0 <= i < len(members) for i in held):
        raise RuntimeError('invalid screening result')
    return {members[i][0] for i in held}


def safe_archive_members(archive, expected, *, screen=False, node='node', allow_extra=False):
    with subprocess.Popen(['zstd', '-q', '-d', '-c', str(archive)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            seen, held, batch = set(), set(), []
            batch_bytes = 0
            with tarfile.open(fileobj=proc.stdout, mode='r|') as tar:
                for item in tar:
                    control.checkpoint()
                    if allow_extra and item.name not in expected:
                        if not item.isfile(): raise RuntimeError('unsafe reused archive member')
                        continue
                    if not item.isfile() or item.name not in expected or item.name in seen or item.size != expected[item.name]['size']:
                        raise RuntimeError('unexpected archive member')
                    seen.add(item.name)
                    with tar.extractfile(item) as stream:
                        screening = screen and (item.name.endswith(('.json', '.log', '.zlist')) or screen == 'browser' and item.name.startswith('evidence/') and Path(item.name).suffix.lower() not in {'.png', '.jpg', '.jpeg', '.webp', '.mp4', '.webm'})
                        if screening and item.size <= 32 * 1024 ** 2:
                            # Bound the batch before reading the next member. A single large member gets its own scan.
                            if batch and (len(batch) >= 128 or batch_bytes + item.size > 16 * 1024 ** 2):
                                held.update(screen_members(node, batch))
                                batch, batch_bytes = [], 0
                            payload = stream.read()
                            digest = hashlib.sha256(payload).hexdigest()
                            batch.append((item.name, payload))
                            batch_bytes += len(payload)
                        else:
                            if screening:
                                held.add(item.name)
                            sha = hashlib.sha256()
                            for block in iter(lambda: stream.read(1024 * 1024), b''):
                                control.checkpoint()
                                sha.update(block)
                            digest = sha.hexdigest()
                    if digest != expected[item.name]['sha256']:
                        raise RuntimeError('source/member digest mismatch')
            while proc.stdout.read(1024 * 1024):
                pass  # tar stops at end markers; drain zstd before checking its exit.
            if seen != expected.keys() or proc.wait(timeout=5):
                raise RuntimeError('incomplete zstd archive')
            if batch:
                held.update(screen_members(node, batch))
            return held
        except BaseException:
            if proc.poll() is None:
                proc.terminate()
            raise


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def atomic_json(path, record):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as f:
        try:
            json.dump(record, f)
            f.flush()
            os.fsync(f.fileno())
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


class Archive:
    def __init__(self, args, slot, scratch, connection):
        self.args, self.scratch = args, scratch
        self.connection = ['ssh', '-oBatchMode=yes', '-oConnectTimeout=10', '-oStrictHostKeyChecking=yes',
                           '-oUpdateHostKeys=no', '-oForwardAgent=no', '-oGSSAPIDelegateCredentials=no',
                           '-oControlMaster=auto', '-oControlPersist=15',
                           '-oControlPath=' + str(connection)]
        self.host = slot['host']; self.target = slot['target']
        self.root = args.root or slot['root']
        if args.root and args.root != '/data00/home/wangsiyu.chris/devbox-run.old-20261118':
            raise RuntimeError('unregistered archive root')
        self.repo = scratch/'repo'; self.proofs = scratch/'readback'
        self.env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_NO_LAZY_FETCH='1', GIT_LFS_SKIP_SMUDGE='1', COPYFILE_DISABLE='1')
        for name in ('GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'):
            self.env.pop(name, None)
        self.base = {'root': self.root, 'cutoff': time.time()-86400, 'retired': bool(args.root)}

    def initialize_repo(self):
        self.git('clone', '--quiet', '--no-checkout', '--depth=1', '--branch=runs', ORIGIN, str(self.repo), outside=True)
        # Do not materialize the history of archive pointers and manifests on the controller.
        self.git('sparse-checkout', 'set', '--no-cone', '/.gitattributes')
        self.git('read-tree', '-mu', 'HEAD')
        self.git('config', '--local', 'lfs.storage', str(self.repo/'.git/lfs'))
        self.git('config', '--local', 'lfs.concurrenttransfers', '1')
        for option in ((), ('--push',)):
            if self.git('remote', 'get-url', *option, 'origin').stdout.decode().strip() != ORIGIN:
                raise RuntimeError('archive origin was rewritten')
        lfsenv = self.git('lfs', 'env').stdout.decode()
        if not any(line.startswith(f'Endpoint={URL}.git/info/lfs (') for line in lfsenv.splitlines()):
            raise RuntimeError('unexpected LFS endpoint')
        self.git('config', '--local', 'core.hooksPath', '.git/hooks')
        self.git('lfs', 'install', '--local', '--skip-smudge')
        if self.git('check-attr', 'filter', '--', 'blobs/check.tar.zst').stdout.decode().strip() != 'blobs/check.tar.zst: filter: lfs':
            raise RuntimeError('archive path lacks configured LFS attributes')

    def git(self, *args, outside=False, timeout=600, check=True):
        return command(['git', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', *([] if outside else ['-C', str(self.repo)]), *args],
                       env=self.env, timeout=timeout, check=check)

    def ssh(self, operation, details, *, destination=None):
        data = json.dumps({**self.base, 'blocked': active_refs(self.args.shared), **details}).encode()
        bound = 1800 if operation in ('describe-group', 'bundle-group') else 330
        script = f'timeout {bound} python3 -c ' + shlex.quote(REMOTE) + ' ' + shlex.quote(operation)
        if destination:
            script = 'set -o pipefail; nice -n 10 ' + script + ' | nice -n 10 zstd -q -T1 -1 -c'
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open('xb') as stream:
                command([*self.connection, self.target, 'bash -c ' + shlex.quote(script)], out=stream, payload=data, timeout=bound+90)
            return
        result = command([*self.connection, self.target, script], payload=data, timeout=bound+30)
        return json.loads(result.stdout)

    @contextmanager
    def compressed_group(self, details):
        data = json.dumps({**self.base, 'blocked': active_refs(self.args.shared), **details}).encode()
        script = 'set -o pipefail; nice -n 10 timeout 1800 python3 -c ' + shlex.quote(REMOTE) + ' bundle-group | nice -n 10 zstd -q -T1 -1 -c'
        # The request is metadata only. Keep SSH stdin independent of the streamed payload.
        with tempfile.TemporaryFile(dir=self.scratch) as request, tempfile.TemporaryFile(dir=self.scratch) as diagnostics:
            request.write(data)
            request.seek(0)
            with subprocess.Popen([*self.connection, self.target, 'bash -c ' + shlex.quote(script)],
                                  stdin=request, stdout=subprocess.PIPE, stderr=diagnostics) as proc:
                timer = threading.Timer(1830, proc.kill)
                timer.start()
                try:
                    yield proc.stdout
                    if rc := proc.wait(timeout=30):
                        diagnostics.seek(0)
                        raise ArchiveCommandError('ssh', subprocess.CompletedProcess([], rc, stderr=diagnostics.read(16384)))
                finally:
                    timer.cancel()
                    timer.join()
                    if proc.poll() is None:
                        proc.kill()

    def stage_group_payload(self, path, details, expected):
        sha, size = hashlib.sha256(), 0
        if self.git('check-attr', '--cached', 'filter', '--', path).stdout.decode().strip() != f'{path}: filter: lfs':
            raise RuntimeError('grouped archive path lacks configured LFS attributes')
        with self.compressed_group(details) as source:
            def blocks():
                nonlocal size
                while True:
                    control.checkpoint()
                    if not select.select([source], [], [], 1)[0]:
                        continue
                    block = os.read(source.fileno(), 1024**2)
                    if not block:
                        break
                    sha.update(block)
                    size += len(block)
                    yield block
            pointer = relay.lfs_clean(['git', '-C', str(self.repo), '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
                                       'lfs', 'clean', '--', path], blocks(), env=self.env, timeout=1890,
                                      checkpoint=control.checkpoint)
        claimed = LFS.fullmatch(pointer.decode())
        digest = sha.hexdigest()
        if not size or not claimed or (claimed[1], int(claimed[2])) != (digest, size):
            raise RuntimeError('LFS clean disagreed with grouped relay hash')
        obj = self.repo/'.git/lfs/objects'/digest[:2]/digest[2:4]/digest
        self.phase('localMemberProof', safe_archive_members, obj, expected)
        # Git stages the precomputed pointer (not the compressed bytes).
        target = self.repo/path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(pointer)

    def pointer(self, path):
        result = self.git('show', f'HEAD:{path}', check=False)
        match = LFS.fullmatch(result.stdout.decode()) if not result.returncode else None
        return (match[1], int(match[2])) if match else None

    def plan(self, after=None):
        names = self.git('ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', self.host).stdout.decode().split('\0')
        published = {Path(item).name.removesuffix('.tar.zst') for item in names if item.endswith('.tar.zst')}
        published.update(getattr(self, 'grouped_runs', set()))
        details = {'maxRuns': self.args.max_runs, 'skipRuns': sorted(published),
                   'payloadFirst': self.args.payload_first, 'largestFirst': self.args.largest_first,
                   'after': after}
        revisit = getattr(self, 'revisit_runs', None)
        if revisit is not None:
            details['onlyRuns'] = sorted(revisit)
            details['maxRuns'] = max(self.args.max_runs, len(revisit))
        held = getattr(self, 'held', None)
        version = getattr(self, 'screen_version', None)
        if held and version:
            details.update(held=held, heldVersion=version, screenVersion=version)
        return self.ssh('list', details)

    def cursor_file(self):
        suffix = (('-retired' if self.args.root else '') + ('-payload' if self.args.payload_first else '')
                  + ('-largest' if self.args.largest_first else '')
                  + ('-verified-patches' if self.args.verified_patches_only else ''))
        return self.args.shared/'archive'/f'.cursor-{self.host}{suffix}.json'

    def read_cursor(self):
        if not self.args.cursor or self.args.inventory or getattr(self, 'revisit_runs', None) is not None:
            return None
        try:
            with os.fdopen(os.open(self.cursor_file(), os.O_RDONLY | os.O_NOFOLLOW)) as f:
                mark = json.load(f)
        except FileNotFoundError:
            return None
        if (type(mark) is not list or len(mark) != 2 or type(mark[0]) is not int
                or not isinstance(mark[1], str) or not re.fullmatch(r'[0-9a-f-]{36}', mark[1])):
            raise RuntimeError('invalid archive cursor')
        return mark

    def save_cursor(self, mark):
        if self.args.cursor and mark and getattr(self, 'revisit_runs', None) is None:
            atomic_json(self.cursor_file(), mark)

    def replay_code(self, run, plan):
        if not plan['replayCandidate'] or self.args.root:
            return []
        script = f"""
            import {{ archiveCompletedRun }} from {json.dumps((HERE/'devbox-run.mjs').as_uri())};
            import {{ prepareRunOutput }} from {json.dumps((HERE/'lib/masking-scope.mjs').as_uri())};
            const [host, target, root, control, shared, out] = process.argv.slice(1);
            const maskScope = prepareRunOutput(out);
            const result = await archiveCompletedRun({{ host, target }}, {{ root, control }}, {{
              config: {{ git: true, evidence: false }}, shared, out, maskScope, sweep: false, includeRows: true
            }});
            process.stdout.write(JSON.stringify(result.archiveRows || []));
        """
        with tempfile.TemporaryDirectory(prefix='replay-', dir=self.scratch) as scratch:
            # This run may publish and verify its own source archive.
            control.begin_publish()
            try:
                result = command([self.args.node, '--input-type=module', '-e', script, self.host, self.target, self.root,
                                  f'{self.root}/runs/{run}', str(self.args.shared), scratch], timeout=190, check=False)
            finally:
                control.publishing = False
            control.finish_publish()
        if result.returncode:
            return []
        rows = json.loads(result.stdout)
        by_name = {(f['name'], f.get('sha256'), f.get('size')): f for f in plan['files']}
        return [by_name[row['name'], row['sha256'], row['size']] for row in rows
                if row['storage'] in ('git', 'repo-lfs') and (row['name'], row['sha256'], row['size']) in by_name]

    def reuse_run(self, run, valid, bundle_path):
        raw = self.git('show', f'HEAD:{bundle_path}.ndjson').stdout
        existing = [json.loads(line) for line in raw.splitlines()]
        embedded = raw
        if existing and all('objectPath' not in row for row in existing):
            # The run-end sidecar includes publication metadata not stored in the tar.
            embedded = ''.join(json.dumps({'name': row['path'], 'sha256': row['sha256'], 'size': row['size']},
                                         separators=(',', ':')) + '\n' for row in existing).encode()
            existing = [{'name': row['path'], 'size': row['size'], 'sha256': row['sha256'],
                         'reason': row.get('reason', 'runner-control-evidence')} for row in existing]
        objects = {bundle_path: {'sha256.ndjson': {'sha256': hashlib.sha256(embedded).hexdigest(), 'size': len(embedded)}}}
        for row in existing:
            destination = row.get('objectPath', bundle_path)
            if destination != bundle_path and not re.fullmatch(r'blobs/[a-f0-9]{2}/[a-f0-9]{64}\.tar\.zst', destination):
                raise RuntimeError('unexpected prior archive object')
            name = row.get('member', row['name'])
            objects.setdefault(destination, {})[name] = row
            row.update(objectPath=destination, member=name)
        matches = {(row['name'], row['size'], row['sha256']): row for row in existing}
        matched = [(f, matches[f['name'], f['size'], f['sha256']]) for f in valid if (f['name'], f['size'], f['sha256']) in matches]
        if not any(f['name'] == 'output.log' or f['name'].startswith('slot-edits/') for f, _ in matched):
            return None
        return (run, [f for f, _ in matched], [r for _, r in matched], bundle_path, objects)

    def source_path(self, run, name):
        return f'{self.root}/runs/{run}/{name}'

    def stage_run(self, plan, month, run, seen_blobs):
        valid = [f for f in plan['files'] if not f.get('hold')]
        if not valid:
            return None
        base = f'{self.host}/{month}/{run}'
        bundle_path = base + '.tar.zst'
        # A run-end bundle or an interrupted sweep may already own the base
        # path. Reuse any matching bulk proof; append rather than overwrite when
        # it did not cover all sources (or was published by the older runner).
        if self.pointer(bundle_path):
            tree = self.git('ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', base + '.parts').stdout.decode().split('\0')
            for prior in [bundle_path, *(name for name in tree if name.endswith('.tar.zst'))]:
                staged = self.reuse_run(run, valid, prior)
                if staged:
                    return staged
            key = hashlib.sha256(json.dumps([self.root, [(f['name'], f['size'], f['sha256']) for f in valid]]).encode()).hexdigest()
            bundle_path = f'{base}.parts/{key}.tar.zst'
            if self.pointer(bundle_path):
                return None  # This exact source set is already published.
        bundle_files, members, objects = [], {}, {}
        manifest = []
        for f in valid:
            name = f['name']
            if name.endswith('.patch'):
                blob = f'blobs/{f["sha256"][:2]}/{f["sha256"]}.tar.zst'
                if blob not in seen_blobs:
                    if not self.pointer(blob):
                        self.ssh('bundle', {'run': run, 'files': [f], 'blob': True}, destination=self.repo/blob)
                    seen_blobs.add(blob)
                objects[blob] = {'payload.patch': f}
            else:
                blob = bundle_path
                bundle_files.append(f)
                members[name] = f
            manifest.append({'name': name, 'size': f['size'], 'sha256': f['sha256'], 'objectPath': blob,
                             'member': 'payload.patch' if name.endswith('.patch') else name,
                             'reason': ('completed-kit-suite-evidence' if self.host == 'mini' else
                                        'opaque-patch-without-verified-git-replay' if name.endswith('.patch') else
                                        'independent-run-log' if name == 'output.log' else 'runner-control-evidence')})
        def pack():
            lines = ''.join(json.dumps(row, separators=(',', ':')) + '\n' for row in manifest)
            self.ssh('bundle', {'run': run, 'files': bundle_files, 'manifest': lines}, destination=self.repo/bundle_path)
            members['sha256.ndjson'] = {'sha256': hashlib.sha256(lines.encode()).hexdigest(), 'size': len(lines.encode())}
            return lines

        lines = pack()
        held = safe_archive_members(self.repo/bundle_path, members, screen=True, node=self.args.node)
        if held:
            (self.repo/bundle_path).unlink()
            bundle_files = [f for f in bundle_files if f['name'] not in held]
            manifest = [f for f in manifest if f['name'] not in held]
            valid = [f for f in valid if f['name'] not in held]
            members = {name: proof for name, proof in members.items() if name not in held}
            print(json.dumps({'heldEvidence': run, 'count': len(held)}), flush=True)
            if not manifest:
                return None
            lines = pack()
            if safe_archive_members(self.repo/bundle_path, members, screen=True, node=self.args.node):
                raise RuntimeError('evidence screening changed during repack')
        (self.repo/(bundle_path + '.ndjson')).write_text(lines)
        objects[bundle_path] = members
        return (run, valid, manifest, bundle_path, objects)

    def verify_batch(self, required, commit):
        # Object IDs and size come from the committed pointers, checked against a fresh cache.
        pointer = {name: self.pointer(name) for name in required}
        if not all(pointer.values()):
            raise RuntimeError('missing committed LFS pointer')
        self.verify_objects(pointer, required, commit)
        return pointer

    def verify_objects(self, pointers, required, commit, exact=None):
        self.proofs.mkdir(mode=0o700)
        self.git('init', '--bare', '--quiet', '--template=', str(self.proofs))
        reader = ('-C', str(self.proofs))
        self.git(*reader, 'config', '--local', 'lfs.storage', str(self.proofs/'lfs'))
        self.git(*reader, 'config', '--local', 'lfs.concurrenttransfers', '1')
        self.git(*reader, 'remote', 'add', 'origin', ORIGIN)
        if self.git(*reader, 'remote', 'get-url', 'origin').stdout.decode().strip() != ORIGIN:
            raise RuntimeError('readback origin was rewritten')
        self.git(*reader, 'fetch', '--no-tags', '--depth=1', 'origin', commit)
        if self.git(*reader, 'rev-parse', 'FETCH_HEAD').stdout.decode().strip() != commit:
            raise RuntimeError('readback commit mismatch')
        objects = {}
        for name, (sha, size) in pointers.items():
            objects.setdefault(sha, []).append((name, size))
        for sha, paths in objects.items():
            self.git(*reader, 'lfs', 'fetch', '--include', paths[0][0], '--exclude=', 'origin', commit, timeout=1200)
            local = self.proofs/'lfs/objects'/sha[:2]/sha[2:4]/sha
            with local.open('rb') as f:
                size = os.fstat(f.fileno()).st_size
                if not all(size == wanted for _name, wanted in paths) or hashlib.file_digest(f, 'sha256').hexdigest() != sha:
                    raise RuntimeError('fresh LFS digest/size mismatch')
            for name, _size in paths:
                safe_archive_members(local, required[name], allow_extra=exact is not None and name not in exact)
            local.unlink()  # The next fetch never shares the preceding object's cache space.
        # The writer is this invocation's private clone, not a shared or source repo.
        try:
            self.git('lfs', 'prune', '--verify-remote', timeout=120)
        except (RuntimeError, subprocess.TimeoutExpired):
            print('archive writer cache prune deferred to private scratch cleanup', file=sys.stderr)

    def execute_quarantine(self):
        required, retire = {}, []
        for key in self.ssh('quarantine-list', {}):
            try:
                plan = self.ssh('quarantine-describe', {'run': key})
            except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
                print(json.dumps({'quarantineHeld': key}), flush=True)
                continue
            if not plan or not plan['files']:
                continue
            path = f'{self.host}/{plan["month"]}/browser-quarantine/{key}.tar.zst'
            manifest = [{'name': row['name'], 'member': 'evidence/'+row['name'], 'size': row['size'], 'sha256': row['sha256']}
                        for row in plan['files']]
            lines = ''.join(json.dumps(row, separators=(',', ':'))+'\n' for row in manifest)
            if self.pointer(path):
                lines = self.git('show', 'HEAD:'+path+'.ndjson').stdout.decode()
                published = [json.loads(line) for line in lines.splitlines()]
                if not all(row in published for row in manifest):
                    print(json.dumps({'quarantineHeld': key, 'reason': 'source changed since publication'}), flush=True)
                    continue
            else:
                published = manifest
                try:
                    self.ssh('quarantine-bundle', {'run': key, 'files': plan['files'], 'manifest': lines}, destination=self.repo/path)
                except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
                    print(json.dumps({'quarantineHeld': key}), flush=True)
                    continue
            expected = {row['member']: row for row in published}
            manifest_bytes = lines.encode()
            expected['sha256.ndjson'] = {'size': len(manifest_bytes), 'sha256': hashlib.sha256(manifest_bytes).hexdigest()}
            if not self.pointer(path):
                if safe_archive_members(self.repo/path, expected, screen='browser', node=self.args.node):
                    print(json.dumps({'quarantineHeld': key, 'reason': 'content requires review'}), flush=True)
                    continue
                (self.repo/(path+'.ndjson')).write_bytes(manifest_bytes)
                self.git('add', '--sparse', '--', path, path+'.ndjson')
            required[path] = expected
            retire.append((path, key, plan, manifest))
            if len(retire) >= self.args.max_runs or sum(row['size'] for _p, _k, item, _m in retire for row in item['files']) >= self.args.batch_gib * GIB:
                break
        if not required:
            return
        control.begin_publish()
        if self.git('diff', '--cached', '--quiet', check=False).returncode == 1:
            self.git('commit', '--quiet', '-m', f'Archive browser evidence quarantined on {self.host}')
            self.git('push', 'origin', f'HEAD:{REF}')
        commit = self.git('rev-parse', 'HEAD').stdout.decode().strip()
        if self.git('ls-remote', '--refs', 'origin', REF).stdout.decode().strip() != f'{commit}\t{REF}':
            raise RuntimeError('quarantine archive branch verification failed')
        pointers = self.verify_batch(required, commit)
        for path, key, plan, manifest in retire:
            sha, size = pointers[path]
            local = Path(plan['workspace'])/'.data/vak-web-runs'
            rows = [{**entry, 'path': str(local/entry['name']), 'host': self.host, 'run': key, 'root': str(self.root),
                     'ownerProject': plan['ownerProject'], 'ownerRun': plan['ownerRun'], 'quarantineId': key,
                     'destination': URL, 'ref': REF, 'commit': commit, 'runBundle': path, 'objectPath': path,
                     'archiveSha256': sha, 'archiveSize': size, 'storage': 'git-lfs',
                     'reason': 'quarantined-browser-evidence', 'verified_at': stamp()} for entry in manifest]
            append(self.args.shared, rows)
            removed = self.ssh('quarantine-retire', {'run': key, 'files': plan['files'], 'commit': commit, 'ref': REF, 'object': path}) or []
            proof = {row['name']: row for row in rows}
            append(self.args.shared, [{'event': 'retired', 'host': self.host, 'path': proof[row['name']]['path'],
                                      'sha256': proof[row['name']]['sha256'], 'quarantineId': key,
                                      'removedBytes': row['bytes'], 'readback_at': stamp()} for row in removed])
            print(json.dumps({'quarantineArchived': key, 'commit': commit, 'removedBytes': sum(r['bytes'] for r in removed)}), flush=True)
        control.finish_publish()

    def metric(self, point):
        dir = self.args.shared/'archive'/'metrics'
        dir.mkdir(mode=0o700, exist_ok=True)
        record = {'host': self.host, 'root': self.root, 'coldBytes': point['coldBytes'], 'freeBytes': point['free'], 'sampledAt': stamp()}
        if isinstance(point.get('total'), int):
            record['totalBytes'] = point['total']
        if point.get('nestedQuarantine'):
            record['nestedQuarantine'] = point['nestedQuarantine']
        suffix = '-retired' if self.args.root else ''
        atomic_json(dir/f'{self.host}{suffix}.json', record)

    def execute(self):
        staged, blobs = [], set()
        code_sources = {}
        after = self.read_cursor()
        metric = self.plan(after)
        if after and not metric['runs']:
            metric = self.plan()
        self.metric(metric)
        print(json.dumps({k: metric[k] for k in ('free', 'coldBytes')}), flush=True)
        if self.args.inventory:
            return
        limit = self.args.batch_gib * GIB
        total, last, held = 0, None, 0
        for when, run, size in metric['runs']:
            if total and total + size > limit:
                break
            last = [when, run]
            if size == 0 and len(staged) >= 16:
                continue
            own_paths = {p for folder in (self.host, 'blobs') for p in (self.repo/folder).rglob('*') if p.is_file()}
            old_blobs = blobs.copy()
            try:
                plan = self.ssh('describe', {'run': run})
                if not plan:
                    continue
                code = self.replay_code(run, plan)
                plan['files'] = [f for f in plan['files'] if f not in code]
                staged_run = self.stage_run(plan, plan['month'], run, blobs)
                if staged_run:
                    code_sources[run] = code
                    staged.append(staged_run)
                    verified_candidates = staged_run[1] + code
                    allocated = sum(f['bytes'] for f in verified_candidates
                                    if f['name'] == 'output.log' or f['name'].startswith('slot-edits/'))
                    total += allocated
                    print(json.dumps({'staged': run, 'allocatedBytes': allocated, 'batchBytes': total}), flush=True)
            except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
                held += 1
                print(json.dumps({'held': run, 'reason': 'screening, transfer, or terminal proof failed'}), flush=True)
                # Discard only objects introduced by this failed run, not blobs
                # already staged for other runs. All paths are in our fresh clone.
                for folder in (self.host, 'blobs'):
                    for file in (self.repo/folder).rglob('*'):
                        if file.is_file() and file not in own_paths:
                            file.unlink()
                blobs = old_blobs
                continue
            if total >= limit:
                break
        if not staged:
            self.save_cursor(last)
            print(json.dumps({'runs': 0, 'heldRuns': held, 'removedBytes': 0, 'free': metric['free'], 'coldBytes': metric['coldBytes'],
                              'endOfPageCycle': len(metric['runs']) < self.args.max_runs}), flush=True)
            return
        required = {}
        for _run, _valid, _manifest, bundle_path, objects in staged:
            for obj, proof in objects.items():
                required[obj] = proof
                if (self.repo/obj).is_file() and not self.pointer(obj):
                    self.git('add', '--sparse', '--', obj)
            if (self.repo/bundle_path).is_file() and not self.pointer(bundle_path):
                self.git('add', '--sparse', '--', bundle_path + '.ndjson')
        control.begin_publish()
        changed = self.git('diff', '--cached', '--quiet', check=False).returncode
        if changed not in (0, 1):
            raise RuntimeError('archive index inspection failed')
        if changed:
            self.git('commit', '--quiet', '-m', f'Archive {len(staged)} cold devbox runs from {self.host}')
        commit = self.git('rev-parse', 'HEAD').stdout.decode().strip()
        if changed:
            self.git('push', 'origin', f'{commit}:{REF}')
        if self.git('ls-remote', '--refs', 'origin', REF).stdout.decode().strip() != f'{commit}\t{REF}':
            raise RuntimeError('archive branch verification failed')
        pointer = self.verify_batch(required, commit)
        results = []
        verified_at = stamp()
        for run, valid, manifest, bundle_path, _objects in staged:
            rows = []
            for entry in manifest:
                sha, size = pointer[entry['objectPath']]
                rows.append({**entry, 'path': self.source_path(run, entry['name']), 'host': self.host, 'run': run, 'root': str(self.root),
                             'destination': URL, 'ref': REF, 'commit': commit, 'runBundle': bundle_path,
                             'archiveSha256': sha, 'archiveSize': size, 'storage': 'git-lfs', 'verified_at': verified_at})
            append(self.args.shared, rows)
            valid = valid + code_sources[run]
            found = {e['name']: e for e in valid}
            for batch in (valid[i:i+128] for i in range(0, len(valid), 128)):
                result = self.ssh('retire', {'run': run, 'files': batch, 'commit': commit, 'ref': REF, 'object': bundle_path})
                retire = [{'event': 'retired', 'host': self.host, 'path': self.source_path(run, f['name']), 'sha256': found[f['name']]['sha256'],
                           'removedBytes': f['bytes'], 'readback_at': stamp()} for f in result]
                append(self.args.shared, retire)
                results.extend(retire)
        self.save_cursor(last)
        control.finish_publish()
        point = self.plan(last)
        self.metric(point)
        self.save_cursor(last)
        print(json.dumps({'verifiedCommit': commit, 'runs': len(staged), 'heldRuns': held, 'retiredFiles': len(results),
                          'removedBytes': sum(r['removedBytes'] for r in results), 'free': point['free'], 'coldBytes': point['coldBytes'],
                          'endOfPageCycle': not point['runs']}), flush=True)


class GroupedArchive(Archive):
    """Pack and transfer independent immutable groups, serialize only Git publication."""

    staging_cursor = None

    def held_file(self):
        suffix = '-retired' if self.args.root else ''
        return self.args.shared/'archive'/f'.held-{self.host}{suffix}.json'

    def load_held(self):
        path = self.held_file()
        try:
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > 32 * 1024 ** 2:
                    return {}
                data = json.load(stream)
        except (FileNotFoundError, OSError, ValueError):
            return {}
        if not isinstance(data, dict) or data.get('screenVersion') != self.screen_version:
            return {}
        runs = data.get('runs')
        if not isinstance(runs, dict):
            return {}
        clean = {}
        for run, entry in runs.items():
            if not isinstance(run, str) or not RUN_ID.fullmatch(run) or not isinstance(entry, dict):
                continue
            held = self.identity_map(entry.get('held'))
            kept = self.identity_map(entry.get('kept'))
            if held:
                clean[run] = {'held': held, 'kept': {name: key for name, key in kept.items() if name not in held}}
        return clean

    @staticmethod
    def identity_map(value):
        clean = {}
        if not isinstance(value, dict):
            return clean
        for name, meta in value.items():
            if not isinstance(name, str) or not isinstance(meta, dict):
                continue
            if not all(key in meta for key in ('size', 'mtime', 'inode')):
                continue
            clean[name] = {'size': str(meta['size']), 'mtime': str(meta['mtime']), 'inode': str(meta['inode'])}
        return clean

    def save_held(self):
        path = self.held_file()
        path.parent.mkdir(mode=0o700, exist_ok=True)
        if path.parent.is_symlink():
            raise RuntimeError('unsafe archive held cache')
        with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as out:
            try:
                json.dump({'screenVersion': self.screen_version, 'runs': self.held}, out, separators=(',', ':'))
                out.flush()
                os.fsync(out.fileno())
                os.replace(out.name, path)
            finally:
                Path(out.name).unlink(missing_ok=True)

    @staticmethod
    def held_key(item):
        if not all(key in item for key in ('size', 'mtime', 'inode')):
            return None
        return {'size': str(item['size']), 'mtime': str(item['mtime']), 'inode': str(item['inode'])}

    def filter_held(self, run, files):
        """Drop unchanged held or already-archived files; any change stays eligible."""
        entry = self.held.get(run)
        if not entry:
            return files
        held_cache, kept_cache = entry['held'], entry['kept']
        kept, seen, changed = [], set(), False
        for item in files:
            name = item['name']
            seen.add(name)
            key = self.held_key(item)
            cached = held_cache.get(name)
            if key is not None and cached == key:
                continue
            if cached is not None:
                del held_cache[name]
                changed = True
            archived = kept_cache.get(name)
            if key is not None and archived == key:
                continue
            if archived is not None:
                del kept_cache[name]
                changed = True
            kept.append(item)
        for name in list(held_cache):
            if name not in seen:
                del held_cache[name]
                changed = True
        for name in list(kept_cache):
            if name not in seen:
                del kept_cache[name]
                changed = True
        if not held_cache:
            self.held.pop(run, None)
            changed = True
        if changed:
            self.held_dirty = True
        return kept

    def record_held(self, entries, held):
        """Remember held files plus the identity of every other local file."""
        lock = getattr(self, 'held_lock', None)
        if lock is None:
            lock = self.held_lock = threading.Lock()
        observed_all = getattr(self, 'observed', {})
        retiring_all = getattr(self, 'retiring', {})
        changed = False
        with lock:
            for entry in entries:
                run = entry['run']
                observed = observed_all.get(run)
                if observed is None:
                    observed = {item['name']: self.held_key(item) for item in entry['files'] if self.held_key(item)}
                retiring = retiring_all.get(run, ())
                previous = self.held.get(run) or {'held': {}, 'kept': {}}
                held_map = {name: key for name, key in previous['held'].items() if name in observed}
                for item in entry['files']:
                    name = item['name']
                    key = self.held_key(item)
                    if item['member'] in held:
                        if key is not None:
                            held_map[name] = key
                        else:
                            held_map.pop(name, None)
                    else:
                        held_map.pop(name, None)
                if held_map:
                    kept_map = {name: key for name, key in observed.items()
                                if name not in held_map and name not in retiring}
                    updated = {'held': held_map, 'kept': kept_map}
                else:
                    updated = None
                if updated != self.held.get(run):
                    changed = True
                    if updated is None:
                        self.held.pop(run, None)
                    else:
                        self.held[run] = updated
        if changed:
            self.held_dirty = True

    def defer_run(self, run):
        if isinstance(run, str) and RUN_ID.fullmatch(run):
            self.deferred.add(run)

    def defer_items(self, items):
        for item in items:
            self.defer_run(item.get('run') if isinstance(item, dict) else item)

    def load_revisit(self, path):
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW)) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 ** 2:
                raise RuntimeError('invalid revisit list')
            runs = json.load(stream)
        if (not isinstance(runs, list) or len(runs) > 4096
                or not all(isinstance(run, str) and RUN_ID.fullmatch(run) for run in runs)):
            raise RuntimeError('invalid revisit list')
        return set(runs)

    def restore_staging_cursor(self):
        if self.staging_cursor is not None:
            after, = self.staging_cursor
            if after is None:
                self.cursor_file().unlink(missing_ok=True)
            else:
                self.save_cursor(after)

    def phase(self, name, fn, *args, **kwargs):
        started = time.monotonic()
        try:
            return fn(*args, **kwargs)
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired):
            print(json.dumps({'failedPhase': name, 'phaseSeconds': round(time.monotonic()-started, 3)}), flush=True)
            raise
        finally:
            with self.timing_lock:
                self.times[name] += time.monotonic() - started

    def refused(self, phase, error):
        with self.timing_lock:
            self.failures[phase] += 1
        detail = str(error) if isinstance(error, ArchiveCommandError) else type(error).__name__
        print(f'archive {self.host} {phase} deferred: {detail}', file=sys.stderr, flush=True)

    def recover_slices(self, items, action, phase):
        if not self.args.continue_on_error:
            return action(items)
        # Retry isolated source races, not a disconnected host or slow transport.
        # Keep the recovery work bounded even if every member was changed.
        pending, results, splits = [items], [], 0
        while pending:
            part = pending.pop()
            try:
                results.extend(action(part))
            except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
                if (len(part) > 1 and splits < 16 and isinstance(error, ArchiveCommandError)
                        and error.reason in ('source-changed', 'source-not-cold', 'missing-source', 'invalid-source')):
                    pivot = len(part)//2
                    pending.extend((part[pivot:], part[:pivot]))
                    splits += 1
                else:
                    self.refused(phase, error)
                    self.defer_items(part)
        return results

    def existing_patches(self, hashes):
        found = {}
        index = self.args.shared/'archive/index.ndjson'
        if not index.exists():
            return found
        with os.fdopen(os.open(index, os.O_RDONLY | os.O_NOFOLLOW)) as stream:
            fcntl.flock(stream.fileno(), fcntl.LOCK_SH)
            for line in stream:
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                digest = row.get('sha256')
                if (digest in hashes and row.get('verified_at') and row.get('storage') == 'git-lfs'
                        and row.get('destination') == URL and row.get('ref') == REF
                        and row.get('name', '').endswith('.patch') and 'member' in row):
                    found[digest] = row
        return {digest: row for digest, row in found.items()
                if self.pointer(row['objectPath']) == (row['archiveSha256'], row['archiveSize'])}

    def group(self, plans):
        group, size = {}, 0
        for plan in plans:
            for row in plan['files']:
                addition = row['size']
                if group and size + addition > self.args.group_gib * GIB:
                    yield list(group.values())
                    group, size = {}, 0
                group.setdefault(plan['run'], {**plan, 'files': []})['files'].append(row)
                size += addition
        if group:
            yield list(group.values())

    def describe_page(self, ids):
        # Bound cold hashing by input bytes as well as run count. Isolate a
        # large patch instead of serializing it behind a whole page of others.
        chunks, keys, size = [], [], 0
        for run, allocated in ids:
            if keys and (len(keys) >= 128 or size+allocated > 192 * 1024**2):
                chunks.append(keys)
                keys, size = [], 0
            keys.append(run)
            size += allocated
        if keys:
            chunks.append(keys)
        def describe(keys):
            return self.recover_slices(keys, lambda batch: self.ssh('describe-group', {'ids': batch}), 'describe-group')
        with ThreadPoolExecutor(max_workers=self.args.pipelines) as pool:
            return [plan for batch in pool.map(describe, chunks) for plan in batch]

    def stage_group(self, plans):
        def make_entries(text_only=False, excluded=()):
            return [{'run': p['run'], 'files': [f for f in p['files'] if f['member'] not in excluded
                    and (not text_only or not f['name'].endswith('.patch'))]} for p in plans]

        def flattened(entries):
            return [(entry['run'], f) for entry in entries for f in entry['files']]

        held = set()
        with tempfile.TemporaryDirectory(prefix='group-', dir=self.scratch) as temp:
            temp = Path(temp)
            screen = temp/'screen.tar.zst'
            text = make_entries(text_only=True)
            expected = {f['member']: f for _run, f in flattened(text)}
            if expected:
                self.phase('screenTransfer', self.ssh, 'bundle-group', {'entries': text}, destination=screen)
                held = self.phase('screenMembers', safe_archive_members, screen, expected, screen='group', node=self.args.node)
                self.record_held(text, held)
            entries = make_entries(excluded=held)
            rows = [{'run': run, **{k: f[k] for k in ('name', 'member', 'size', 'sha256')}} for run, f in flattened(entries)]
            if not rows:
                return None
            manifest = ''.join(json.dumps(row, separators=(',', ':'))+'\n' for row in rows)
            digest = hashlib.sha256(manifest.encode()).hexdigest()
            path = f'{self.host}/{plans[0]["month"]}/groups/{digest}.tar.zst'
            expected = {row['member']: row for row in rows}
            expected['sha256.ndjson'] = {'size': len(manifest.encode()), 'sha256': digest}
            if not self.pointer(path):
                self.phase('payloadTransfer', self.stage_group_payload, path, {'entries': entries, 'manifest': manifest}, expected)
                (self.repo/(path+'.ndjson')).write_text(manifest)
            return path, expected, rows, held

    def publish(self, add):
        if add:
            self.phase('gitStage', self.git, 'add', '--sparse', '--', *add)
            self.git('commit', '--quiet', '-m', f'Archive grouped cold run evidence from {self.host}')
            oids = [self.pointer(path)[0] for path in add if path.endswith('.tar.zst')]
            # Push objects first. Publish the ref only after its content is available.
            self.phase('gitLfsUpload', self.git, 'lfs', 'push', '--object-id', 'origin', *oids, timeout=1200)
        archive_dir = self.args.shared/'archive'
        with os.fdopen(os.open(archive_dir/'push.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.git('fetch', '--no-tags', 'origin', REF)
            remote = self.git('rev-parse', 'FETCH_HEAD').stdout.strip()
            if add:
                self.git('rebase', 'FETCH_HEAD')
            else:
                self.git('merge', '--ff-only', 'FETCH_HEAD')
            commit = self.git('rev-parse', 'HEAD').stdout.decode().strip()
            if commit.encode() != remote:
                self.phase('gitRefPush', self.git, 'push', 'origin', f'{commit}:{REF}', timeout=1200)
            if self.git('ls-remote', '--refs', 'origin', REF).stdout.decode().strip() != f'{commit}\t{REF}':
                raise RuntimeError('grouped archive branch verification failed')
        return commit

    @contextmanager
    def retire_stream(self):
        script = 'timeout 3600 python3 -c ' + shlex.quote(REMOTE) + ' retire-stream'
        with subprocess.Popen([*self.connection, self.target, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as proc:
            pending = bytearray()

            def request(details):
                proc.stdin.write(json.dumps({**self.base, 'blocked': active_refs(self.args.shared), **details}).encode()+b'\n')
                proc.stdin.flush()
                deadline = time.monotonic()+360
                while b'\n' not in pending:
                    remaining = deadline-time.monotonic()
                    if remaining <= 0 or not select.select([proc.stdout], [], [], remaining)[0]:
                        raise RuntimeError('archive retirement readback timed out')
                    chunk = os.read(proc.stdout.fileno(), 65536)
                    if not chunk:
                        raise RuntimeError('archive retirement stream closed')
                    pending.extend(chunk)
                    if len(pending) > 1024**2:
                        raise RuntimeError('invalid archive retirement response')
                end = pending.index(b'\n')
                rows = json.loads(bytes(pending[:end]))
                del pending[:end+1]
                if not isinstance(rows, list):
                    raise RuntimeError('remote retirement refused')
                return rows

            try:
                yield request
            finally:
                try:
                    proc.stdin.close()
                    proc.wait(timeout=12)
                except (OSError, subprocess.TimeoutExpired):
                    if proc.poll() is None:
                        proc.terminate()
                    proc.wait(timeout=15)

    def finalize_run(self, run, files, code, proof, pointers, commit, retire):
        rows, selected = [], []
        for f in files:
            row = proof.get((run, f['name'])) or (proof.get(f['sha256']) if f['name'].endswith('.patch') else None)
            if not row or row['size'] != f['size']:
                continue
            path = row['objectPath']
            pin = pointers.get(path)
            if pin is None:
                raise RuntimeError('unverified grouped object')
            rows.append({'name': f['name'], 'member': row['member'], 'size': f['size'], 'sha256': f['sha256'],
                         'path': self.source_path(run, f['name']), 'host': self.host, 'run': run, 'root': str(self.root),
                         'destination': URL, 'ref': REF, 'commit': commit, 'runBundle': path, 'objectPath': path,
                         'archiveSha256': pin[0], 'archiveSize': pin[1], 'storage': 'git-lfs', 'verified_at': stamp(),
                         'reason': ('opaque-patch-without-verified-git-replay' if f['name'].endswith('.patch') else
                                    'independent-run-log' if f['name'] == 'output.log' else 'runner-control-evidence')})
            if self.args.reuse_verified_patches and row.get('verified_at'):
                rows[-1].update(verificationMethod='prior-lfs-readback-and-exact-source-sha',
                                previousVerificationAt=row.get('previousVerificationAt', row['verified_at']))
            if f['name'] == 'output.log' or f['name'].startswith('slot-edits/'):
                selected.append(f)
        append(self.args.shared, rows)
        selected.extend(code)
        if not selected:
            return 0, 0
        known = {f['name']: f for f in selected}
        removed = []
        for off in range(0, len(selected), 128):
            object_path = rows[0]['objectPath'] if rows else None
            events = retire({'run': run, 'files': selected[off:off+128], 'commit': commit, 'ref': REF, 'object': object_path})
            removed.extend({'event': 'retired', 'host': self.host, 'path': self.source_path(run, f['name']),
                            'sha256': known[f['name']]['sha256'], 'removedBytes': f['bytes'], 'readback_at': stamp()} for f in events)
        append(self.args.shared, removed)
        return sum(r['removedBytes'] for r in removed), len(removed)

    def retire_lane(self, ids, process):
        if not self.args.continue_on_error:
            with self.retire_stream() as retire:
                return [process(run, retire) for run in ids]
        done, errors, retire = [], 0, None
        with ExitStack() as stream:
            for run in ids:
                try:
                    if retire is None:
                        retire = stream.enter_context(self.retire_stream())
                    done.append(process(run, retire))
                    errors = 0
                except (RuntimeError, ValueError, OSError, subprocess.TimeoutExpired) as error:
                    self.refused('retire', error)
                    self.defer_run(run)
                    errors += 1
                    # A per-run refusal leaves the protocol synchronized; a
                    # transport failure needs a fresh stream for the next run.
                    if str(error) != 'remote retirement refused':
                        stream.close()
                        retire = None
                        if errors >= 3: break
        return done

    def execute(self):
        self.times, self.failures, self.timing_lock = Counter(), Counter(), threading.Lock()
        started = time.monotonic()
        self.grouped_runs = set()
        self.screen_version = screen_version()
        self.held = self.load_held()
        self.held_lock = threading.Lock()
        self.held_dirty = False
        self.deferred = set()
        revisit = getattr(self.args, 'revisit_file', None)
        self.revisit_runs = self.load_revisit(revisit) if revisit else None
        index = self.args.shared/'archive/index.ndjson'
        if index.exists():
            with os.fdopen(os.open(index, os.O_RDONLY | os.O_NOFOLLOW)) as stream:
                fcntl.flock(stream.fileno(), fcntl.LOCK_SH)
                for line in stream:
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if (row.get('verified_at') and row.get('host') == self.host and row.get('root') == str(self.root)
                            and '/groups/' in row.get('objectPath', '')):
                        self.grouped_runs.add(row['run'])
        after = self.read_cursor()
        metric = self.phase('inventory', self.plan, after)
        if after and not metric['runs'] and metric.get('earlier', True):
            metric = self.phase('inventory', self.plan)
        self.deferred.update(metric.get('deferred') or ())
        self.metric(metric)
        print(json.dumps({'host': self.host, 'free': metric['free'], 'coldBytes': metric['coldBytes']}), flush=True)
        if self.args.inventory:
            return
        ids, sizes, allocated = {}, [], 0
        for when, run, size in metric['runs']:
            if ids and allocated + size > self.args.batch_gib * GIB:
                break
            ids[run] = [when, run]
            sizes.append((run, size))
            allocated += size
        processed_all = len(ids) == len(metric['runs'])
        last = next(reversed(ids.values()), None)
        if self.args.continue_on_error and last and self.revisit_runs is None:
            # Record pagination, not verification. Skipped data is still local
            # and will be reconsidered on the next complete cycle.
            self.staging_cursor = (after,)
            self.save_cursor(last)
        plans = self.phase('remotePlan', self.describe_page, sizes) if ids else []
        code, patches, all_files = {}, {}, {}
        observed, retiring = {}, {}
        for plan in plans:
            run = plan['run']
            code[run] = [] if self.args.verified_patches_only else self.phase('sourceReplay', self.replay_code, run, plan)
            observed[run] = {f['name']: self.held_key(f) for f in plan['files'] if self.held_key(f)}
            eligible = [f for f in plan['files'] if not f.get('hold') and f not in code[run]]
            plan['files'] = self.filter_held(run, eligible)
            if self.args.verified_patches_only:
                plan['files'] = [f for f in plan['files'] if f['name'].endswith('.patch')]
            all_files[run] = list(plan['files'])
            retiring[run] = ({f['name'] for f in plan['files']
                              if f['name'] == 'output.log' or f['name'].startswith('slot-edits/')}
                             | {f['name'] for f in code[run]})
            for f in plan['files']:
                if f['name'].endswith('.patch'):
                    patches.setdefault(f['sha256'], (run, f['name']))
        self.observed, self.retiring = observed, retiring
        if self.held_dirty:
            with self.held_lock:
                self.save_held()
            self.held_dirty = False
        lockdir = self.args.shared/'archive'/'patch-claims'
        lockdir.mkdir(mode=0o700, exist_ok=True)
        if lockdir.is_symlink():
            raise RuntimeError('unsafe patch claim directory')
        with ExitStack() as stack:
            previous = self.existing_patches(patches)
            granted = set()
            for digest in (() if self.args.verified_patches_only else patches.keys() - previous.keys()):
                lock = stack.enter_context(os.fdopen(os.open(lockdir/digest, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'w'))
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    granted.add(digest)
                except BlockingIOError:
                    pass  # Another host owns the transfer; revisit this payload on the next page cycle.
            if granted:
                self.git('fetch', '--no-tags', 'origin', REF)
                self.git('merge', '--ff-only', 'FETCH_HEAD')
            refreshed = self.existing_patches(granted)
            previous.update(refreshed)
            granted -= refreshed.keys()
            for plan in plans:
                retained = []
                for f in plan['files']:
                    patch = f['name'].endswith('.patch')
                    digest = f['sha256']
                    if patch and not (digest in granted and patches[digest] == (plan['run'], f['name'])):
                        if digest not in previous and digest not in granted:
                            self.defer_run(plan['run'])
                        continue
                    f['member'] = 'patches/'+digest+'.patch' if patch else f'runs/{plan["run"]}/{f["name"]}'
                    retained.append(f)
                plan['files'] = retained
            groups = list(self.group([plan for plan in plans if plan['files']]))
            with ThreadPoolExecutor(max_workers=self.args.pipelines) as pool:
                def stage(parts):
                    return [result] if (result := self.stage_group(parts)) else []
                staged = [value for group in groups for value in self.recover_slices(group, stage, 'bundle-group')]
                new_paths = [name for path, _expected, _rows, _held in staged if not self.pointer(path) for name in (path, path+'.ndjson')]
                control.begin_publish()
                self.staging_cursor = None
                commit = self.publish(new_paths) if new_paths or previous or staged else self.git('rev-parse', 'HEAD').stdout.decode().strip()
                expected = {path: proof for path, proof, _rows, _held in staged}
                proof = dict(previous)
                # Prior receipts are hash-pinned at the same remote object path. Require fresh
                # object/member proof also for opaque patches reused from earlier batches.
                reused_pins = {}
                for digest, row in previous.items():
                    path = row['objectPath']
                    if self.args.reuse_verified_patches:
                        pin = (row['archiveSha256'], row['archiveSize'])
                        if self.pointer(path) != pin:
                            raise RuntimeError('previously verified patch pointer changed after refresh')
                        reused_pins[path] = pin
                    else:
                        # A reused opaque member may live in either archive format.
                        expected.setdefault(path, {})[row['member']] = {'size': row['size'], 'sha256': digest}
                pointers = self.phase('lfsReadback', self.verify_grouped, expected, commit, {p for p, *_ in staged}) if expected else {}
                pointers.update(reused_pins)
                for path, _expected, rows, _held in staged:
                    for row in rows:
                        item = {**row, 'objectPath': path}
                        proof[row['sha256'] if row['name'].endswith('.patch') else (row['run'], row['name'])] = item
                if self.held_dirty:
                    with self.held_lock:
                        self.save_held()
                        self.held_dirty = False
                t = time.monotonic()
                def retire_run(run, retire):
                    return self.finalize_run(run, all_files[run], code[run], proof, pointers, commit, retire)
                ids = list(all_files)
                lanes = [ids[off::self.args.pipelines] for off in range(self.args.pipelines) if off < len(ids)]
                finished = [v for batch in pool.map(lambda ids: self.retire_lane(ids, retire_run), lanes) for v in batch]
                self.times['retirement'] = time.monotonic() - t
                self.grouped_runs.update(run for run, _name in (k for k in proof if isinstance(k, tuple)))
        control.finish_publish()
        if staged or metric.get('more') is None:
            point = self.phase('inventory', self.plan, last) if last else metric
            end_of_cycle = not point['runs']
        else:
            point = metric
            end_of_cycle = not metric['runs'] or (processed_all and not metric['more'])
        if self.revisit_runs is not None and not end_of_cycle:
            processed = set(ids)
            self.deferred.update(row[1] for row in point.get('runs', [])
                                 if isinstance(row, list) and len(row) >= 2 and isinstance(row[1], str) and row[1] not in processed)
        if point is not metric:
            self.metric(point)
        self.save_cursor(last)
        print(json.dumps({'host': self.host, 'verifiedCommit': commit, 'runs': len(plans), 'groups': len(staged),
                          'effectivePipelines': min(len(lanes), self.args.pipelines), 'relayPipelines': min(1, len(groups)), 'heldEvidence': sum(len(v[3]) for v in staged),
                          'retiredFiles': sum(n for _b, n in finished), 'removedBytes': sum(b for b, _n in finished),
                          'free': point['free'], 'coldBytes': point['coldBytes'], 'endOfPageCycle': end_of_cycle,
                          'deferredRuns': sorted(self.deferred),
                          'pageFailures': dict(self.failures), 'timingSeconds': {k: round(v, 3) for k, v in self.times.items()},
                          'wallSeconds': round(time.monotonic()-started, 3)}), flush=True)

    def verify_grouped(self, required, commit, exact):
        pins = {name: self.pointer(name) for name in required}
        if not all(pins.values()):
            raise RuntimeError('missing grouped or reused LFS pointer')
        self.verify_objects(pins, required, commit, exact)
        return pins


class KitArchive(Archive):
    """Retire gate reports only after their own successful preflight receipt."""
    def __init__(self, args, scratch):
        super().__init__(args, {'host': 'mini', 'target': '', 'root': str(args.shared/'kit-landings')}, scratch, scratch/'unused')
        self.landings = Path(self.root)
        if self.landings.resolve(strict=True) != self.landings or not self.landings.is_dir():
            raise RuntimeError('unsafe kit evidence root')
        self.paths = {}

    @staticmethod
    def source(path, bound):
        if path.resolve() != path:
            raise ValueError('non-canonical kit evidence path')
        f = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_nlink != 1 or st.st_size > bound:
            f.close()
            raise ValueError('unsafe kit evidence source')
        return f, st

    def pending(self):
        refs = set()
        for group in ('ready', 'chains', 'flakes'):
            for file in (self.landings/group).glob('*.json'):
                try:
                    f, _ = self.source(file, 1024 ** 2)
                    with f:
                        row = json.load(f)
                    if group != 'flakes' and row.get('status') in ('done', 'failed'):
                        continue
                    values = re.findall(r'[^" ]+/preflight-[\w.-]+/suites-1\.json', json.dumps(row))
                    refs.update(values)
                except FileNotFoundError:
                    continue
        return refs

    def eligible(self, directory, blocked):
        report = directory/'suites-1.json'
        try:
            f, st = self.source(directory/'preflight.json', 1024 ** 2)
            with f:
                receipt = json.load(f)
            if (st.st_mtime > self.base['cutoff'] or receipt.get('version') != 1 or receipt.get('smoke') != 'pass'
                    or receipt.get('suiteReport') != str(report) or str(report) in blocked):
                return None
            f, info = self.source(report, 32 * 1024 ** 2)
            with f:
                return info if info.st_mtime <= self.base['cutoff'] else None
        except (OSError, ValueError, AttributeError):
            return None

    def source_path(self, run, name):
        return str(self.paths[run]/name)

    def ssh(self, operation, details, *, destination=None):
        blocked = self.pending()
        if operation == 'list':
            total = 0
            rows = []
            for directory in self.landings.glob('preflight-*'):
                if not re.fullmatch(r'preflight-[\w.-]+', directory.name):
                    continue
                info = self.eligible(directory, blocked)
                if not info:
                    continue
                run = str(uuid.uuid5(uuid.NAMESPACE_URL, str(directory)))
                self.paths[run] = directory
                size = info.st_blocks * 512
                total += size
                key = [int(info.st_mtime), run]
                if key > (details.get('after') or [0, '']):
                    rows.append([*key, size])
            usage = os.statvfs(self.landings)
            return {'free': usage.f_bavail * usage.f_frsize, 'coldBytes': total, 'runs': sorted(rows)[:details['maxRuns']]}
        directory = self.paths[details['run']]
        if not self.eligible(directory, blocked):
            return [] if operation == 'retire' else None
        name = 'suites-1.json'
        p = directory/name
        f, st = self.source(p, 32 * 1024 ** 2)
        with f:
            digest = hashlib.file_digest(f, 'sha256').hexdigest()
            item = dict(name=name, size=st.st_size, bytes=st.st_blocks * 512, sha256=digest,
                        inode=str(st.st_ino), ctime=str(st.st_ctime_ns))
            if st.st_ctime_ns != os.fstat(f.fileno()).st_ctime_ns:
                raise ValueError('kit evidence changed')
            if operation == 'describe':
                month = time.strftime('%Y-%m', time.gmtime(st.st_mtime))
                return dict(month=month, files=[item], replayCandidate=False)
            if details['files'] != [item]:
                raise ValueError('kit evidence changed since plan')
            if operation == 'bundle':
                destination.parent.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryFile(dir=self.scratch) as raw:
                    with tarfile.open(fileobj=raw, mode='w') as pack:
                        for member, size, stream in (('sha256.ndjson', len(details['manifest'].encode()), BytesIO(details['manifest'].encode())),
                                                     (name, st.st_size, f)):
                            info = tarfile.TarInfo(member)
                            info.mode = 0o600
                            info.size = size
                            stream.seek(0)
                            pack.addfile(info, stream)
                    raw.seek(0)
                    with destination.open('xb') as out:
                        if subprocess.run(['zstd', '-q', '-1', '-T1', '-c'], stdin=raw, stdout=out, stderr=subprocess.DEVNULL, timeout=30).returncode:
                            raise RuntimeError('kit evidence compression failed')
                return
            if operation != 'retire':
                raise RuntimeError('invalid kit evidence operation')
            atomic_json(directory/'cold-archive.json', {'run': details['run'], 'ref': details['ref'], 'commit': details['commit'], 'object': details['object']})
            if not os.path.samestat(st, p.lstat()) or st.st_ctime_ns != os.fstat(f.fileno()).st_ctime_ns or str(p) in self.pending():
                return []
            p.unlink()
            if p.exists() or p.is_symlink():
                raise RuntimeError('kit evidence unlink not confirmed')
            return [{'name': name, 'bytes': item['bytes']}]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument('--slot', help='already-owned host-bound res slot')
    target.add_argument('--kit-mini', action='store_true', help='only closed preflight evidence under the controller kit-landings root')
    parser.add_argument('--by')
    parser.add_argument('--root', help='explicit retired root on .219 only')
    parser.add_argument('--shared', type=Path, default=Path(os.environ.get('RULES_SHARED', Path.home()/'.claude/orchestrator/_shared')))
    parser.add_argument('--scratch', required=True, type=Path, help='fresh task output parent on the controller')
    parser.add_argument('--node', default='node')
    parser.add_argument('--batch-gib', type=float, default=10)
    parser.add_argument('--max-runs', type=int, default=256)
    parser.add_argument('--inventory', action='store_true')
    parser.add_argument('--cursor', action='store_true', help='resume after the previous page; revisit holdbacks on the next cycle')
    parser.add_argument('--yield-to-browser', action='store_true', help='release the host between archive transactions for res browser-cold waiters')
    parser.add_argument('--payload-first', action='store_true', help='process positive-size logs and edits before receipts')
    parser.add_argument('--largest-first', action='store_true', help='order cold run payloads by descending allocated bytes')
    parser.add_argument('--reuse-verified-patches', action='store_true',
                        help='reuse journaled LFS patch proof after checking the published pointer and local SHA-256')
    parser.add_argument('--verified-patches-only', action='store_true',
                        help='retire only already archived patches, without pushing any evidence')
    parser.add_argument('--continue-on-error', action='store_true',
                        help='checkpoint a page before processing and isolate individual source failures')
    parser.add_argument('--revisit-file', help='JSON list of deferred run ids to revisit instead of paging all runs')
    parser.add_argument('--quarantine', action='store_true', help='archive detached browser-evidence quarantine')
    parser.add_argument('--grouped', action='store_true', help='bundle multiple cold runs in each LFS object')
    parser.add_argument('--group-gib', type=float, default=1)
    parser.add_argument('--pipelines', type=int, default=3)
    args = parser.parse_args()
    if (not 0 < args.batch_gib <= 20 or not 1 <= args.max_runs <= (2048 if args.grouped else 256)
            or not 1 <= args.group_gib <= 4 or not 1 <= args.pipelines <= 4 or not args.scratch.is_dir()):
        parser.error('invalid batch size, run cap or scratch')
    if args.continue_on_error and not (args.grouped and args.cursor):
        parser.error('--continue-on-error requires --grouped and --cursor')
    if args.revisit_file and not args.grouped:
        parser.error('--revisit-file requires --grouped')
    if (args.largest_first or args.verified_patches_only or args.reuse_verified_patches) and not args.grouped:
        parser.error('patch priority and proof reuse require --grouped')
    if args.verified_patches_only:
        args.reuse_verified_patches = args.payload_first = True
    if args.grouped and (args.kit_mini or args.quarantine):
        parser.error('--grouped supports standard devbox run archives only')
    if args.quarantine and (args.root or args.kit_mini or args.inventory or args.payload_first):
        parser.error('--quarantine requires a live devbox root')
    if args.kit_mini:
        if args.root or args.by or args.payload_first or args.batch_gib > 0.25 or args.max_runs > 32:
            parser.error('use --kit-mini with --batch-gib <=0.25 and --max-runs <=32')
        slot = None
    else:
        if not re.fullmatch(r'devbox-cn-[a-z0-9.-]+', args.slot) or not args.by:
            parser.error('expected a devbox lease ID and holder')
        hold = args.shared/'locks'/f'{args.slot}.d'/'info'
        with os.fdopen(os.open(hold, os.O_RDONLY | os.O_NOFOLLOW)) as file:
            holder = dict(line.split('\t', 1) for line in file.read(32768).splitlines() if '\t' in line)
        if holder.get('by') != args.by or holder.get('pid') != str(os.getppid()):
            raise RuntimeError('archive requires a live host-bound parent hold')
        slot = json.loads(command([str(HERE/'res/res'), 'slot-host', args.slot], timeout=15,
                                  env=dict(os.environ, RES_DIR=str(args.shared), RULES_SHARED=str(args.shared))).stdout)
        if (slot.get('slot') != args.slot or slot.get('kind') != 'remote'
                or slot['host'] not in ('10.37.251.219', '10.199.23.51', '10.37.121.175')
                or (args.root and slot['host'] != '10.37.251.219')):
            raise RuntimeError('host not in archive scope')
    args.shared = args.shared.resolve(strict=True)
    if args.yield_to_browser and slot is not None:
        control.shared, control.host = args.shared, slot['host']
        control.checkpoint()
    archive_dir = args.shared/'archive'
    archive_dir.mkdir(mode=0o700, exist_ok=True)
    if archive_dir.is_symlink():
        raise RuntimeError('unsafe archive directory')
    relay_name = slot['host'] if args.grouped else None
    with relay.relay_slot(args.shared, relay_name), os.fdopen(os.open(archive_dir/'bulk.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'w') as f:
        mode = fcntl.LOCK_SH if args.grouped else fcntl.LOCK_EX
        fcntl.flock(f.fileno(), mode | fcntl.LOCK_NB)
        with ExitStack() as locks:
            if args.grouped:
                host_lock = locks.enter_context(os.fdopen(os.open(archive_dir/f'bulk-{slot["host"]}.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'w'))
                fcntl.flock(host_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            scratch = locks.enter_context(tempfile.TemporaryDirectory(prefix='cold-batch-', dir=args.scratch))
            if args.kit_mini:
                archive = KitArchive(args, Path(scratch))
                archive.initialize_repo()
                archive.execute()
                return
            with tempfile.TemporaryDirectory(prefix='cold-ssh-', dir='/tmp') as sock:
                klass = GroupedArchive if args.grouped else Archive
                archive = klass(args, slot, Path(scratch), Path(sock)/'mux')
                try:
                    archive.initialize_repo()
                    archive.execute_quarantine() if args.quarantine else archive.execute()
                except ArchivePause:
                    if args.grouped:
                        archive.restore_staging_cursor()
                    raise
                finally:
                    command([*archive.connection, '-O', 'exit', archive.target], check=False, timeout=15, cleanup=True)


def cli():
    def stop(_sig, _frame):
        control.stopping = True

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    try:
        main()
    except ArchivePause as pause:
        sys.exit(pause.code)
    except (BlockingIOError, relay.RelayBusy):
        print('bulk archive deferred: archive or relay lock busy', file=sys.stderr)
        sys.exit(75)
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
        # Do not emit subprocess stderr or source values.
        print(f'bulk archive stopped: {type(error).__name__}: {error if isinstance(error, RuntimeError) else "operation refused"}', file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    cli()
