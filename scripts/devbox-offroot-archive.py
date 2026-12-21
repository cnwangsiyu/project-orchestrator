#!/usr/bin/env python3
"""Relay an approved off-root snapshot through the mini's private archive."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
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
TOOLS = ('devbox-offroot.py', 'devbox-offroot-screen.mjs', 'devbox-transfer-check.mjs', 'build-log-findings.mjs',
         'credential-labels.mjs', 'devbox-inputs.mjs', 'is-main.mjs', 'nightly-audit.mjs', 'private-key-blocks.mjs',
         'properties-log-findings.mjs', 'xml-log-findings.mjs')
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
        self('remote', 'add', 'origin', archive.ORIGIN)
        for args in [(), ('--push',)]:
            require(self('remote', 'get-url', *args, 'origin').decode().strip() == archive.ORIGIN, 'archive origin rewritten')
        for key in ['lfs.url', 'lfs.pushurl', 'remote.origin.lfsurl', 'remote.origin.lfspushurl']:
            require(self.result('config', '--get', key, check=False).returncode == 1, 'LFS endpoint override refused')
        require(any(x.startswith(ENDPOINT) for x in self('lfs', 'env').decode().splitlines()), 'private LFS endpoint was not verified')

    def result(self, *args, **kwargs):
        return command(['git', '-C', str(self.folder), '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
                        '-c', 'core.hooksPath=/dev/null', *args],
                       timeout=self.timeout, env=self.env, **kwargs)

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
        with tempfile.TemporaryFile(dir=git.folder) as f:
            h, size = hashlib.sha256(), 0
            while size < part_size:
                chunk = stream.read(min(part_size - size, engine.MIB))
                if not chunk:
                    break
                f.write(chunk)
                h.update(chunk)
                size += len(chunk)
            if not size:
                return parts
            row = {'name': name, 'size': size, 'sha256': h.hexdigest()}
            f.seek(0)
            require(git('lfs', 'clean', '--', f'{prefix}/{name}', src=f) == pointer(row), 'LFS clean disagreed with relay hash')
            git.blob(f'{prefix}/{name}', pointer(row))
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
    git('push', 'origin', f'{tip}:{ref}')
    require(git.remote_tip(ref) == tip, 'archive ref did not read back at published commit')
    return tip


def readback(git, prefix, commit, expected=None, destination=None):
    ref = f'refs/heads/{prefix}'
    git('fetch', '--no-tags', '--depth=1', 'origin', ref)
    require(git('rev-parse', 'FETCH_HEAD').decode().strip() == commit, 'fetch did not return the pinned commit')
    manifest = json.loads(git('show', f'{commit}:{prefix}/snapshot.json'))
    require(expected is None or manifest == expected, 'remote manifest differs from screened relay')
    parts = part_plan(manifest, prefix)
    for row in parts:
        require(git('show', f'{commit}:{prefix}/{row["name"]}') == pointer(row), 'remote LFS pointer mismatch')
    require(not any(git.object(r).exists() for r in parts), 'readback must use independent LFS storage')
    git('lfs', 'fetch', '--include', f'{prefix}/part-*', '--exclude', '', 'origin', commit)
    for row in parts:
        checksummed(row, git.object(row))
    engine.verify_tar([git.object(row) for row in parts], manifest['members'], destination)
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

    def deploy(self):
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode='w') as t:
            for file in TOOLS:
                t.add(HERE / 'lib' / file, arcname=file, recursive=False)
        self(f'umask 077; mkdir {self.stage} && tar -xf - -C {self.stage}', data=payload.getvalue())

    def args(self, action, request):
        return self.argv(shlex.join(['timeout', '-k', '10', str(self.timeout), 'python3', '-B', self.stage + '/devbox-offroot.py', action, self.stage, json_bytes(request).decode().rstrip('\n')]))

    def read(self, name, out=None, check=True):
        require(name in ('capture.json', 'delete.ndjson'), 'invalid remote receipt')
        return self(shlex.join(['cat', '--', f'{self.stage}/{name}']), out=out, check=check)

    def cleanup(self):
        self(shlex.join(['rm', '-rf', '--', self.stage]))


def read_capture(raw):
    plan = json.loads(raw)
    require(isinstance(plan['members'], list) and isinstance(plan['held'], list), 'invalid host snapshot receipt')
    require(isinstance(plan['uncheckablePids'], list) and all(type(pid) is int and pid > 0 for pid in plan['uncheckablePids']),
            'invalid host liveness receipt')
    for row in plan['held']:
        require(set(row) == {'path', 'reason'} and isinstance(row['path'], str) and re.fullmatch(r'[a-z-]+', row['reason']), 'invalid held receipt')
    for row in plan['members']:
        require(set(row) == {'path', 'size', 'mode', 'mtime', 'sha256'} and engine.safe_name(row['path']) and not engine.protected_name(row['path']) and SHA.fullmatch(row['sha256'])
                and type(row['size']) is int and row['size'] >= 0 and type(row['mode']) is int and 0 <= row['mode'] <= 0o777 and type(row['mtime']) is int, 'invalid archive member receipt')
    return plan


def ingest(args, shared):
    require(args.approval and all(c.isprintable() for c in args.approval) and len(args.approval) <= 200, 'provide the scoped owner decision reference')
    require(args.path.startswith(('/', '~/')), 'use an explicit source path, not a glob')
    prefix = stamp(args)
    args.out.mkdir(mode=0o700)
    receipt(args.out / 'request.json', json_bytes(dict(host=args.host, ownerProject=args.project, label=args.label, source=args.path, approval=args.approval)))
    with tempfile.TemporaryDirectory(prefix='offroot-relay-', dir=args.scratch) as temp, lease(shared, args) as (row, roots):
        scratch = Path(temp)
        ssh = SSH(row['target'], args.timeout_min * 60)
        git = Git(scratch / 'relay', ssh.timeout)
        require(git.remote_tip(f'refs/heads/{prefix}') is None, 'archive label already exists; choose a new label')
        request = {'source': args.path, 'roots': roots}
        keep_stage = False
        ssh.deploy()
        try:
            # Only compressed, screened tar bytes are relayed; no Git/LFS login on the devbox.
            with (args.out / 'host-snapshot.log').open('xb') as diagnostic:
                proc = subprocess.Popen(ssh.args('snapshot', request), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=diagnostic)
                try:
                    parts = split(git, proc.stdout, prefix)
                    require(proc.wait(timeout=20) == 0, 'source capture failed; see host-snapshot.log')
                finally:
                    proc.stdout.close()
                    if proc.poll() is None:
                        proc.terminate()
                        proc.wait(timeout=20)
            raw = ssh.read('capture.json').stdout
            capture = read_capture(raw)
            receipt(args.out / 'liveness.json', json_bytes(dict(uncheckablePids=capture['uncheckablePids'])))
            if capture['uncheckablePids']:
                print('some SSH-user processes were not checkable; see liveness.json', file=sys.stderr)
            receipt(args.out / 'held.ndjson', b''.join(json_bytes(r) for r in capture['held']))
            require(capture['members'], 'no screened members to archive; see held.ndjson')
            manifest = dict(schema=1, prefix=prefix, host=args.host, ownerProject=args.project, label=args.label,
                            members=capture['members'], parts=parts)
            for p in parts:
                checksummed(p, git.object(p))
            engine.verify_tar([git.object(p) for p in parts], manifest['members'])
            commit = publish(git, prefix, manifest)
            shutil.rmtree(git.folder)
            reader = Git(scratch / 'readback', ssh.timeout)
            readback(reader, prefix, commit, manifest)
            capture_sha = hashlib.sha256(raw).hexdigest()
            record = dict(kind='verified-offroot-lfs', host=args.host, project=args.project, ownerProject=args.project,
                          approval=args.approval, target=capture['source'], archiveRef=f'refs/heads/{prefix}',
                          archiveCommit=commit, repositoryPath=prefix, origin=archive.ORIGIN, snapshotParts=parts,
                          memberCount=len(manifest['members']), heldCount=len(capture['held']), captureSha256=capture_sha,
                          verification='independent ref fetch, LFS fetch, part and tar member SHA-256', at=now())
            receipt(args.out / 'verified.json', json_bytes(record))
            (shared / 'archive').mkdir(mode=0o700, exist_ok=True)
            require(not (shared / 'archive').is_symlink(), 'unsafe archive ledger directory')
            archive.append(shared, [record])
            print(f'verified {commit} {prefix} files={record["memberCount"]} held={record["heldCount"]}', flush=True)
            if args.delete_after_verify:
                # Never delete without a durable local intent and indexed LFS proof.
                require(registered(shared, args)[1] == roots, 'runner boundary changed before deletion')
                receipt(args.out / 'delete-intent.json', json_bytes(dict(commit=commit, host=args.host, scratch=ssh.stage, captureSha256=capture_sha)))
                keep_stage = True
                try:
                    result = command(ssh.args('retire', {**request, 'commit': commit, 'captureSha256': capture_sha}), timeout=ssh.timeout + 20, check=False)
                    if result.stderr:
                        receipt(args.out / 'delete-host.log', result.stderr)
                finally:
                    log = ssh.read('delete.ndjson', check=False)
                    if log.returncode == 0:
                        receipt(args.out / 'delete.ndjson', log.stdout)
                require(result.returncode == 0 and log.returncode == 0, 'deletion refused or incomplete; see journal and delete-intent.json')
                last = json.loads(log.stdout.splitlines()[-1])
                require(last == {'state': 'complete', 'count': len(manifest['members'])}, 'deletion readback incomplete')
                archive.append(shared, [dict(kind='offroot-deleted', host=args.host, ownerProject=args.project, project=args.project,
                                             archiveCommit=commit, archiveRef=record['archiveRef'], target=capture['source'],
                                             memberCount=last['count'], journal=str(args.out / 'delete.ndjson'), at=now())])
                keep_stage = False
                print(f'deleted and verified absent: {last["count"]} files')
            print(f'held paths: {args.out / "held.ndjson"}')
        finally:
            if not keep_stage:
                ssh.cleanup()


def restore(args):
    require(OID.fullmatch(args.commit), 'restore requires the indexed 40-digit archive commit')
    require(not os.path.lexists(args.out), 'restore output already exists')
    prefix = stamp(args)
    with tempfile.TemporaryDirectory(prefix='offroot-readback-', dir=args.scratch) as temp, tempfile.TemporaryDirectory(prefix='.offroot-restore-', dir=args.out.parent) as staged:
        extracted = Path(staged) / 'files'
        extracted.mkdir(mode=0o700)
        manifest = readback(Git(Path(temp) / 'fetch', args.timeout_min * 60), prefix, args.commit, destination=extracted)
        require(not os.path.lexists(args.out), 'restore output appeared during verification')
        # mkdir is exclusive; it is only published after all files are verified.
        args.out.mkdir(mode=0o700)
        for entry in extracted.iterdir():
            os.rename(entry, args.out / entry.name)
        print(f'restored and verified {len(manifest["members"])} files at {args.out}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    for action in ('ingest', 'restore'):
        p = commands.add_parser(action)
        for name in ('host', 'project', 'label'):
            p.add_argument(f'--{name}', required=True)
        p.add_argument('--out', required=True, type=Path, help='fresh directory for local receipts or restored files')
        p.add_argument('--scratch', type=Path, help='mini scratch filesystem for one compressed snapshot')
        p.add_argument('--timeout-min', type=int, default=360)
        if action == 'ingest':
            p.add_argument('--slot', required=True)
            p.add_argument('--path', required=True)
            p.add_argument('--approval', required=True, help='owner decision reference covering the exact host/path and any deletion')
            p.add_argument('--delete-after-verify', action='store_true')
        else:
            p.add_argument('--commit', required=True)
    args = parser.parse_args()
    valid(args)
    require(1 <= args.timeout_min <= 720, 'timeout must be between 1 and 720 minutes')
    args.out = args.out.absolute()
    require(args.out.parent.resolve() == args.out.parent, 'output parent must be canonical')
    if args.scratch is not None:
        args.scratch = args.scratch.resolve(strict=True)
        require(args.scratch.is_dir(), 'scratch must be a directory')
    os.umask(0o077)
    shared = Path(os.environ.get('RES_DIR') or os.environ.get('RULES_SHARED') or Path.home() / '.claude/orchestrator/_shared').resolve()
    os.environ['RES_DIR'] = str(shared)
    ingest(args, shared) if args.action == 'ingest' else restore(args)


if __name__ == '__main__':
    def stop(_sig, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop)
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        print(f'off-root archive stopped: {error if isinstance(error, engine.Refused) else type(error).__name__}', file=sys.stderr)
        sys.exit(1)
