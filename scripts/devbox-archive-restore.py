#!/usr/bin/env python3
"""Restore hash-pinned cold archive members to a new directory."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile

OID = re.compile(r'[a-f0-9]{40}')
ARCHIVE = 'https://code.byted.org/wangsiyu.chris/devbox-archive'
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')


def git(repo, *args, out=None, payload=None):
    env = dict(os.environ, GIT_NO_LAZY_FETCH='1', GIT_TERMINAL_PROMPT='0')
    env['GIT_LFS_SKIP_SMUDGE'] = '0' if payload is not None else '1'
    source = {'input': payload} if payload is not None else {'stdin': subprocess.DEVNULL}
    result = subprocess.run(['git', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-C', str(repo), *args],
                            **source, stdout=out or subprocess.PIPE, stderr=subprocess.PIPE, check=False,
                            timeout=900, env=env)
    if result.returncode:
        raise RuntimeError(f'Git restore failed (exit {result.returncode})')
    return result.stdout


def remote(value):
    if not re.fullmatch(r'https://code\.byted\.org/(?![.-])[\w.-]+(?:/(?![.-])[\w.-]+)+', value):
        raise RuntimeError('not an indexed Codebase repository')
    return 'git@code.byted.org:' + value.removeprefix('https://code.byted.org/') + '.git'


def member(name):
    if not re.fullmatch(r'[\w./-]+', name) or any(p in ('', '.', '..', '.git') for p in name.split('/')):
        raise RuntimeError('invalid restore member')
    return name


def verify(file, size, digest):
    with file.open('rb') as source:
        if file.stat().st_size != size or hashlib.file_digest(source, 'sha256').hexdigest() != digest:
            raise RuntimeError('restore size/SHA-256 mismatch')


def fetch(repo, row, ref):
    origin = remote(row['destination']); pin = row['commit']
    if not OID.fullmatch(pin):
        raise RuntimeError('invalid restore commit')
    git(repo, 'init', '--quiet')
    git(repo, 'remote', 'add', 'origin', origin)
    if git(repo, 'remote', 'get-url', 'origin').decode().strip() != origin:
        raise RuntimeError('restore origin was rewritten')
    git(repo, 'fetch', '--quiet', '--no-tags', 'origin', ref)
    if git(repo, 'rev-parse', 'FETCH_HEAD').decode().strip() != pin:
        raise RuntimeError('indexed restore commit mismatch')


def restore_lfs(repo, out, rows):
    pins = {}
    for row in rows:
        pins.setdefault(row['commit'], []).append(row)
    for pin, entries in pins.items():
        restore_lfs_commit(repo, out, pin, entries)


def restore_lfs_commit(repo, out, pin, rows):
    if any(r['destination'] != ARCHIVE or r['ref'] != 'refs/heads/runs' for r in rows):
        raise RuntimeError('unexpected archive evidence branch')
    fetch(repo, rows[0], pin)
    git(repo, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', pin)
    groups = {}
    for row in rows:
        groups.setdefault(member(row['objectPath']), []).append(row)
    for obj, records in groups.items():
        if not obj.endswith('.tar.zst') or not re.match(r'^(?:blobs/[0-9a-f]{2}/|(?:mini|[0-9.]+)/[0-9]{4}-[0-9]{2}/)', obj):
            raise RuntimeError('invalid LFS archive object path')
        git(repo, 'lfs', 'pull', '--include='+obj, '--exclude=')
        archive = repo/obj
        verify(archive, records[0]['archiveSize'], records[0]['archiveSha256'])
        needed = {}
        for row in records:
            needed.setdefault(member(row.get('member', row['name'])), []).append(row)
        seen = set()
        with subprocess.Popen(['zstd', '-q', '-d', '-c', str(archive)], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            try:
                with tarfile.open(fileobj=proc.stdout, mode='r|') as tar:
                    for entry in tar:
                        if entry.name not in needed:
                            continue
                        if not entry.isfile() or entry.name in seen:
                            raise RuntimeError('unexpected or duplicated archive member')
                        seen.add(entry.name)
                        first = None
                        for row in needed[entry.name]:
                            target = out/member(row['name'])
                            target.parent.mkdir(parents=True, exist_ok=True)
                            with target.open('xb') as file:
                                if first is None:
                                    with tar.extractfile(entry) as source:
                                        shutil.copyfileobj(source, file, 1024 * 1024)
                                    first = target
                                else:
                                    with first.open('rb') as source:
                                        shutil.copyfileobj(source, file, 1024 * 1024)
                            verify(target, row['size'], row['sha256'])
                if proc.wait(timeout=5) or seen != needed.keys():
                    raise RuntimeError('incomplete archive restore')
            except BaseException:
                if proc.poll() is None:
                    proc.terminate()
                raise


def restore_git(repo, out, rows):
    top = rows[0]
    if not top['ref'].startswith('refs/heads/archive/devbox/') or not OID.fullmatch(top['base']):
        raise RuntimeError('unexpected source restore ref or base')
    fetch(repo, top, top['ref'])
    for row in rows:
        name = member(row['name'])
        tip = row.get('stagedCommit') if name.endswith('.index.patch') else row['commit']
        if not isinstance(tip, str) or not OID.fullmatch(tip):
            raise RuntimeError('invalid staged archive commit')
        target = out/name
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as f:
            git(repo, '-c', 'diff.algorithm=myers', '-c', 'core.quotePath=true', 'diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', row['base'], tip, '--', out=f)
        verify(target, row['size'], row['sha256'])
    assets = {obj['sha256']: obj for row in rows for obj in row.get('lfs', [])}
    if assets:
        endpoint = top['destination'] + '.git/info/lfs'
        if not any(line.startswith(f'Endpoint={endpoint} (') for line in git(repo, 'lfs', 'env').decode().splitlines()):
            raise RuntimeError('unexpected source LFS endpoint')
    for sha, obj in assets.items():
        if not re.fullmatch(r'[0-9a-f]{64}', sha) or type(obj['size']) is not int or obj['size'] < 0:
            raise RuntimeError('invalid indexed source LFS object')
        target = out/'lfs-objects'/sha
        target.parent.mkdir(mode=0o700, exist_ok=True)
        pin = f'version https://git-lfs.github.com/spec/v1\noid sha256:{sha}\nsize {obj["size"]}\n'.encode()
        if not target.exists():
            with target.open('xb') as stream:
                git(repo, 'lfs', 'smudge', '--', member(obj['path']), out=stream, payload=pin)
        verify(target, obj['size'], sha)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--index', required=True, type=Path)
    parser.add_argument('--host', required=True)
    parser.add_argument('--run', required=True)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--root', help='disambiguate the same run ID across live and retired roots')
    parser.add_argument('--name')
    a = parser.parse_args()
    if not UUID.fullmatch(a.run) or not re.fullmatch(r'(?:mini|\d+(?:\.\d+){3})', a.host) or a.out.exists() or a.out.is_symlink():
        parser.error('expected a host, run UUID and fresh output path')
    rows = {}
    roots = set()
    prefix = f'/runs/{a.run}/'
    with a.index.open() as f:
        for line in f:
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue  # An interrupted journal append is not a restore proof.
            if a.host == 'mini':
                root, separator, name = row.get('root', ''), row.get('run') == a.run, row.get('name')
            else:
                root, separator, name = row.get('path', '').partition(prefix)
            if (row.get('host') != a.host or not separator or name != row.get('name') or not row.get('verified_at')
                    or row.get('storage') not in ('git-lfs', 'git', 'repo-lfs') or (a.root and root != a.root)):
                continue
            if a.name is None or a.name == name:
                roots.add(root)
                rows[name] = row
    if not rows or len(roots) > 1:
        parser.error('no verified members, or run exists in multiple roots (select --root)')
    groups = {}
    for row in rows.values():
        kind = 'lfs' if row['storage'] == 'git-lfs' else 'git'
        groups.setdefault((kind, row['destination'], row['commit'], row['ref']), []).append(row)
    # Verify in scratch first so a failed readback never looks like a completed restore.
    with tempfile.TemporaryDirectory(prefix='.devbox-restore-', dir=a.out.parent) as tmp:
        staging = Path(tmp)/'verified'
        staging.mkdir(mode=0o700)
        for n, ((kind, *_), selected) in enumerate(groups.items()):
            repo = Path(tmp)/f'repo-{n}'
            repo.mkdir()
            (restore_lfs if kind == 'lfs' else restore_git)(repo, staging, selected)
        a.out.mkdir(mode=0o700)
        for entry in staging.iterdir():
            entry.rename(a.out/entry.name)
    print(f'Restored and verified {len(rows)} members')
