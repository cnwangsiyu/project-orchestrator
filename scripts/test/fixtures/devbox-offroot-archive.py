"""Synthetic off-root trees and a local Git/LFS archive; no real hosts or credentials."""
from contextlib import contextmanager
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import os
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
import zipfile

SCRIPTS = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('relay', SCRIPTS / 'devbox-offroot-archive.py')
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)
engine = relay.engine


@contextmanager
def refuses(message):
    try:
        yield
    except (engine.Refused, FileNotFoundError) as error:
        assert message in str(error), str(error)
    else:
        raise AssertionError('operation should have refused: ' + message)


def capture(source, runner, stage, compressed):
    stage.mkdir(mode=0o700)
    request = dict(source=str(source), roots=[str(runner)])
    # Unrelated processes on a shared runner may be nondumpable. The targeted
    # Linux tests below exercise real procfs entries; isolate the capture here.
    helper = """import importlib.util,json,pathlib,sys
spec=importlib.util.spec_from_file_location('worker',sys.argv[1]); w=importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
p=pathlib.Path(sys.argv[2]); w.process_entries=lambda: ()
if sys.platform != 'linux' or w.os.getuid() == 0:
    w.boundary=lambda req:(p,p.stat())
if sys.platform != 'linux':
    w.socket_idle=lambda _:None
w.snapshot(json.loads(sys.argv[3]),pathlib.Path(sys.argv[4]))
"""
    with compressed.open('wb') as out:
        return subprocess.run([sys.executable, '-B', '-c', helper, str(SCRIPTS / 'lib/devbox-offroot.py'), str(source), json.dumps(request), str(stage)], stdout=out, stderr=subprocess.PIPE, timeout=35)


def verify_no_mutation(path, before):
    assert path.read_bytes() == before


def core(scratch):
    source, runner = scratch / 'project-ci', scratch / 'devbox-run'
    source.mkdir(); runner.mkdir()
    live = runner / 'internal'; live.mkdir()
    alias = scratch / 'alias'; alias.symlink_to(live, target_is_directory=True)
    dirty = source / 'nested'; dirty.mkdir()
    secret = source / '.env'; secret.write_text('fixture configuration')
    hold = source / 'log.txt'; hold.write_text('pass' + 'word: ' + 'fixture-value-never-uploaded\n')
    with zipfile.ZipFile(source / 'capsule.zip', 'w') as jar:
        jar.writestr('dir/.env', 'fixture archive content')
    with zipfile.ZipFile(source / 'safe.zip', 'w') as jar:
        jar.writestr('dir/fixture.txt', 'plain archive content')
    archive_paths = {'nested/report.txt', 'safe.zip', 'paths.ts', 'nested/fixture.db', 'model.bin', 'nested/libstuff.so', 'media.mov'}
    (source / 'paths.ts').write_text('authorization = fromContext();\naccessKey: "Enter";\nconst token = getValue();\n'
                                     'const example = {token: "example-value-with-12345"};\n'
                                     'const dsn = "http://test-user:test-pass@example.org:1234";\n')
    for name in ('model.bin', 'nested/libstuff.so', 'media.mov'):
        (source / name).write_bytes(b'\x00\xff\x7fDATA\0' * 123)
    with sqlite3.connect(dirty / 'fixture.db') as db:
        db.execute('create table captures (frame int)')
    regen = {'work/venv/lib/python/binfile': 'python-venv', 'python/lib/site-packages/support.py': 'python-site-packages',
             'p/__pycache__/codec.pyc': 'python-bytecode', 'node_modules/module/source.js': 'node-modules',
             '.cache/pip/wheels/binary': 'package-cache', 'work/CMakeFiles/module.o': 'build-output',
             **{f'work/{d}/output': 'build-output' for d in ('build', 'dist', '.gradle', 'DerivedData', 'target')}}
    for name in regen:
        path = source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b'\0regenerable fixture\xff')
    (source / 'node_modules/.npmrc').write_text('fixture configuration')
    (source / 'work/build/signature.bin').write_bytes(b'\0' * (engine.MIB - 10) + b'-----BEGIN ' + b'PRIVATE KEY-----\xff')
    with zipfile.ZipFile(source / 'work/build/cached.whl', 'w', compression=zipfile.ZIP_DEFLATED) as jar:
        jar.writestr('sub/.env', 'fixture archive content')
    target = dirty / 'report.txt'; target.write_text('off-root sample\n'); target.chmod(0o640)
    links = {'outside': str(live), 'dangling': '../missing/' + 'fixture' * 30, 'self-link': 'self-link',
             'nested/relative': 'report.txt'}
    for name, dest in links.items():
        (source / name).symlink_to(dest)
    archive_paths.update(links)
    (source / 'node_modules/.bin').mkdir()
    (source / 'node_modules/.bin/tool').symlink_to('../module/source.js')
    (source / 'work/venv/python').symlink_to('/usr/bin/python3')
    (source / 'custom-python/bin').mkdir(parents=True)
    (source / 'custom-python/pyvenv.cfg').write_text('home = /fixture/python\n')
    (source / 'custom-python/bin/python').symlink_to('/usr/bin/python3')
    archive_paths.add('custom-python/pyvenv.cfg')
    (source / 'work/build/private-link').symlink_to('../../.env')
    (source / 'hardlink-origin').write_text('shared inode fixture')
    os.link(source / 'hardlink-origin', source / 'hardlink-copy')
    os.mkfifo(source / 'stale.fifo')
    with socket.socket(socket.AF_UNIX) as bound:
        cwd = Path.cwd()
        try:
            os.chdir(source)
            bound.bind('runtime.sock')
        finally:
            os.chdir(cwd)
        if sys.platform == 'linux':
            with refuses('source contains a live Unix socket'):
                engine.socket_idle(source / 'runtime.sock')
    assert stat.S_ISSOCK((source / 'runtime.sock').lstat().st_mode)
    extra_regen = {'node_modules/.bin/tool': ('symlink', 'node-modules', '../module/source.js'),
                   'work/venv/python': ('symlink', 'python-venv', '/usr/bin/python3'),
                   'custom-python/bin/python': ('symlink', 'python-venv', '/usr/bin/python3'),
                   'stale.fifo': ('fifo', 'stale-runtime-artifact', None),
                   'runtime.sock': ('socket', 'stale-runtime-artifact', None)}
    compressed = scratch / 'tar.zst'
    request = dict(source=str(source), roots=[str(runner)])
    stage = scratch / 'host'
    if sys.platform == 'linux' and os.getuid() != 0:
        with refuses('overlaps a runner'):
            engine.boundary(dict(source=str(live), roots=[str(runner)]))
        with patch.object(engine.os, 'getuid', return_value=os.getuid() + 1):
            with refuses('not owned by SSH user'):
                engine.boundary(request)
        with refuses('noncanonical'):
            engine.boundary(dict(source=str(alias), roots=[str(runner)]))
        home_alias = scratch.parent / f'{scratch.name}-home'
        home_alias.symlink_to(scratch, target_is_directory=True)
        try:
            with patch.dict(os.environ, HOME=str(home_alias)):
                assert engine.boundary(dict(source='~/project-ci', roots=[str(runner)]))[0] == source
        finally:
            home_alias.unlink()
        mounts = [(runner, '1:1', Path('/disk/project-ci')), (source.parent, '1:1', Path('/disk')), (Path('/'), '1:2', Path('/'))]
        with patch.object(engine, 'mount_table', return_value=mounts):
            with refuses('aliases runner'):
                engine.boundary(request)
        with subprocess.Popen([sys.executable, '-c', 'import sys,time; f=open(sys.argv[1]); print("ready",flush=True); time.sleep(20)', str(target)], stdout=subprocess.PIPE) as active:
            try:
                assert active.stdout.readline() == b'ready\n'
                with patch.object(engine, 'process_entries', return_value=[Path('/proc') / str(active.pid)]), refuses('source in use by PID'):
                    engine.idle(source)
            finally:
                active.terminate()
        with subprocess.Popen([sys.executable, '-c', 'import time; print("ready",flush=True); time.sleep(20)'], cwd=dirty, stdout=subprocess.PIPE) as active:
            try:
                assert active.stdout.readline() == b'ready\n'
                with patch.object(engine, 'process_entries', return_value=[Path('/proc') / str(active.pid)]), refuses('source in use by PID'):
                    engine.idle(source)
            finally:
                active.terminate()
        proc = Path('/proc/self').resolve()
        deny_fd = Path.iterdir
        def denied(path):
            if path == proc / 'fd':
                raise PermissionError
            return deny_fd(path)
        with patch.object(engine.os, 'getpid', return_value=0), patch.object(engine, 'process_entries', return_value=[proc]), \
             patch.object(Path, 'iterdir', denied), refuses('cannot inspect ordinary SSH-user PID'):
            engine.idle(source)
        helper = 'import ctypes,time; assert ctypes.CDLL(None).prctl(4,0,0,0,0)==0; print("ready",flush=True); time.sleep(20)'
        with subprocess.Popen([sys.executable, '-c', helper], stdout=subprocess.PIPE) as protected:
            try:
                assert protected.stdout.readline() == b'ready\n'
                with patch.object(engine, 'process_entries', return_value=[Path('/proc') / str(protected.pid)]):
                    assert engine.idle(source) == {protected.pid}
            finally:
                protected.terminate()
    device_source = scratch / 'device-fixture'
    (device_source / 'build').mkdir(parents=True)
    (device_source / 'build/node').touch()
    real_stat = os.stat

    def device_stat(name, **options):
        st = real_stat(name, **options)
        if name == 'node' and options.get('dir_fd') is not None:
            return SimpleNamespace(st_mode=stat.S_IFCHR | 0o600, st_uid=st.st_uid, st_dev=st.st_dev)
        return st

    with patch.object(engine.os, 'stat', device_stat):
        assert engine.inventory(device_source, device_source.stat())['held'] == [dict(path='build/node', reason='unsupported-link-or-special-file')]
    result = capture(source, runner, stage, compressed)
    assert result.returncode == 0, result.stderr.decode()
    contents = (stage / 'capture.json').read_bytes()
    plan = relay.read_capture(contents)
    assert plan['uncheckablePids'] == []
    assert {x['path'] for x in plan['members']} == archive_paths
    holds = {r['path']: (r['reason'], r.get('rule')) for r in plan['held']}
    assert holds == {'.env': ('protected-path', None), 'capsule.zip': ('protected-container-path', 'credential-path'),
                     'log.txt': ('protected-content', 'password-literal'), 'hardlink-copy': ('unsupported-link-or-special-file', None),
                     'hardlink-origin': ('unsupported-link-or-special-file', None), 'node_modules/.npmrc': ('protected-path', None),
                     'work/build/signature.bin': ('protected-content', 'private-key'),
                     'work/build/private-link': ('protected-link-target', 'credential-path'),
                     'work/build/cached.whl': ('protected-container-path', 'credential-path')}
    assert {r['path']: r['target'] for r in plan['members'] if r.get('type') == 'symlink'} == links
    assert {r['path']: (r['type'], r['rule'], r.get('target')) for r in plan['regenerable'] if 'type' in r} == extra_regen
    assert {r['path']: r['venvRoot'] for r in plan['regenerable'] if 'venvRoot' in r} == {'custom-python/bin/python': 'custom-python'}
    inventory = engine.inventory(source, source.stat())
    candidates = {row['path'] for row in inventory['candidates']}
    chunk = dict(plan, held=[row for row in plan['held'] if row['path'] in candidates])
    relay.validate_chunk(chunk, inventory, inventory['candidates'])
    modified = [dict(row, venvRoot='.') if 'venvRoot' in row else row for row in chunk['regenerable']]
    with refuses('chunk regenerable identity mismatch'):
        relay.validate_chunk(dict(chunk, regenerable=modified), inventory, inventory['candidates'])
    assert {r['path']: r['rule'] for r in plan['regenerable'] if 'type' not in r} == regen
    assert all(r['size'] == len(b'\0regenerable fixture\xff') for r in plan['regenerable'] if 'type' not in r)
    assert engine.content_rule('dsn.txt', b'https://fixture-user:fixture-pass@service.invalid-example.local') == 'credential-url'
    assert engine.content_rule('config.json', b'{"apiKey":"testphrase1234567890"}') == 'key-or-token-literal'
    assert b'fixture-value-never-uploaded' not in contents
    engine.verify_tar([compressed], plan['members'])
    with refuses('archive member SHA-256 mismatch'):
        engine.verify_tar([compressed], [dict(r, sha256='0' * 64) if 'sha256' in r else r for r in plan['members']])
    with refuses('archive symlink target mismatch'):
        engine.verify_tar([compressed], [dict(r, target='changed') if r['path'] == 'outside' else r for r in plan['members']])
    with refuses('archive member would be used as a directory'):
        engine.verify_tar([compressed], [*plan['members'], dict(plan['members'][0], path='outside/report.txt')])
    collision = scratch / 'restore-collision'; collision.mkdir()
    (collision / 'nested').symlink_to(live)
    # A previous chunk may already have restored a link. A following chunk must
    # not use it as a parent, even though each chunk is individually valid.
    try:
        engine.verify_tar([compressed], plan['members'], collision)
    except OSError:
        assert not list(live.iterdir())
    else:
        raise AssertionError('restore followed a symlink parent')
    restored = scratch / 'restored'; restored.mkdir()
    engine.verify_tar([compressed], plan['members'], restored)
    verify_no_mutation(restored / 'nested/report.txt', b'off-root sample\n')
    assert (restored / 'nested/report.txt').stat().st_mode & 0o777 == 0o640
    assert not (restored / '.env').exists()
    assert {name: os.readlink(restored / name) for name in links} == links
    assert not any(os.path.lexists(restored / name) for name in extra_regen)
    if sys.platform == 'linux' and os.getuid() != 0:
        deletion = dict(request, commit='1' * 40, captureSha256=hashlib.sha256(contents).hexdigest(), deleteAfterVerify=True)
        with refuses('deletion capture identity mismatch'):
            engine.retire(dict(deletion, captureSha256='0' * 64), stage)
        with patch.object(engine, 'process_entries', return_value=[]):
            engine.retire(deletion, stage)
        journal = [json.loads(l) for l in (stage / 'delete.ndjson').read_text().splitlines()]
        assert {r['path']: r['kind'] for r in journal if r['state'] == 'absent'} == {
            **dict.fromkeys(archive_paths, 'archive'), **dict.fromkeys(regen.keys() | extra_regen.keys(), 'regenerable')}
        assert journal[0]['uncheckablePids'] == []
        assert journal[-1] == {'count': len(archive_paths) + len(regen) + len(extra_regen), 'state': 'complete'}
        assert all(not os.path.lexists(source / name) for name in archive_paths | regen.keys() | extra_regen.keys())
        assert live.is_dir() and not list(live.iterdir())
        assert all(os.path.lexists(source / name) for name in holds)
        target.write_text('second capture\n')
        stage2 = scratch / 'again'
        done = capture(source, runner, stage2, compressed.with_suffix('.another'))
        assert done.returncode == 0, done.stderr.decode()
        target.write_text('changed after capture\n')
        with patch.object(engine, 'process_entries', return_value=[]), refuses('deletion member changed'):
            engine.retire(dict(request, commit='1' * 40, captureSha256=hashlib.sha256((stage2 / 'capture.json').read_bytes()).hexdigest()), stage2)
        verify_no_mutation(target, b'changed after capture\n')
        assert '"state":"complete"' not in (stage2 / 'delete.ndjson').read_text()
        link_root = scratch / 'link-root'; link_root.mkdir()
        replacement = link_root / 'artifact'; replacement.symlink_to('missing')
        stage3 = scratch / 'link-check'
        done = capture(link_root, runner, stage3, compressed.with_suffix('.link'))
        assert done.returncode == 0, done.stderr.decode()
        raw = (stage3 / 'capture.json').read_bytes()
        deletion = dict(deletion, source=str(link_root), captureSha256=hashlib.sha256(raw).hexdigest())
        replacement.unlink()
        replacement.symlink_to('missing-replacement')
        with patch.object(engine, 'process_entries', return_value=[]), refuses('deletion member changed'):
            engine.retire(deletion, stage3)
        assert os.readlink(replacement) == 'missing-replacement'
    return compressed, plan['members']



def retirement_recovery(scratch):
    worker = SCRIPTS / 'lib/devbox-offroot.py'
    helper = """import errno,importlib.util,json,os,pathlib,sys
spec=importlib.util.spec_from_file_location('worker',sys.argv[1]); w=importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
r=json.loads(sys.argv[3]); source=pathlib.Path(r['source']); w.boundary=lambda _:(source,source.stat()); w.process_entries=lambda: ()
mode=sys.argv[4]
def rename(old_fd,old,new_fd,new):
    if mode == 'deny':
        raise OSError(errno.EACCES, 'fixture')
    w.require(w.absent(new,new_fd), 'fixture destination exists')
    os.rename(old,new,src_dir_fd=old_fd,dst_dir_fd=new_fd)
    if mode == 'moved':
        os._exit(91)
w.rename_noreplace=rename
chmod=os.fchmod
def crash_chmod(fd, mode):
    chmod(fd, mode)
    os._exit(91)
if mode == 'mode':
    os.fchmod=crash_chmod
unlink=os.unlink
def crash_unlink(name, **opts):
    unlink(name,**opts)
    os._exit(91)
if mode == 'unlinked':
    os.unlink=crash_unlink
try:
    w.retire(r,pathlib.Path(sys.argv[2]))
except w.Refused as e:
    print(e,file=sys.stderr)
    sys.exit(1)
"""
    runner = scratch / 'devbox-run'

    def case(name):
        root, stage = scratch / name, scratch / (name + '-stage')
        path = root / 'source/.data/output.txt'
        path.parent.mkdir(parents=True)
        path.write_text('screened fixture\n')
        held = path.parent / '.env'
        held.write_text('protected fixture\n')
        path.parent.chmod(0o555)
        path.parent.parent.chmod(0o555)
        done = capture(root, runner, stage, scratch / (name + '.zst'))
        assert done.returncode == 0, done.stderr.decode()
        raw = (stage / 'capture.json').read_bytes()
        request = dict(source=str(root), roots=[str(runner)], commit='1' * 40, deleteAfterVerify=True,
                       captureSha256=hashlib.sha256(raw).hexdigest())
        return root, stage, path, held, request

    def run(stage, request, fault='none'):
        return subprocess.run([sys.executable, '-B', '-c', helper, str(worker), str(stage), json.dumps(request), fault],
                              capture_output=True, timeout=20)

    for fault in ('deny', 'mode', 'moved', 'unlinked', 'legacy-intact', 'legacy-missing', 'legacy-conflict'):
        root, stage, path, held, request = case('retire-' + fault)
        try:
            if fault.startswith('legacy'):
                quarantine = root / '.offroot-delete-legacy01'
                saved = quarantine / '0'
                if fault != 'legacy-intact':
                    quarantine.mkdir(mode=0o700)
                    if fault == 'legacy-missing':
                        path.parent.chmod(0o755)
                        path.unlink()
                        path.parent.chmod(0o555)
                    else:
                        saved.write_text('unproved fixture')
                with (stage / 'delete.ndjson').open('x') as log:
                    engine.journal(log, state='start', commit=request['commit'], captureSha256=request['captureSha256'])
                    engine.journal(log, state='intent', path='source/.data/output.txt', kind='archive', quarantine=str(saved))
                if fault != 'legacy-intact':
                    result = run(stage, request)
                    assert result.returncode == 1 and b'operation=reconcile-intent errno=ESTALE' in result.stderr
                    if fault == 'legacy-conflict':
                        assert path.is_file() and saved.read_text() == 'unproved fixture'
                    continue
            else:
                result = run(stage, request, fault)
                if fault == 'deny':
                    assert result.returncode == 1 and b'path="source/.data/output.txt" operation=rename-to-quarantine errno=EACCES' in result.stderr
                    assert path.is_file() and stat.S_IMODE(path.parent.stat().st_mode) == 0o555
                else:
                    assert result.returncode == 91, result.stderr.decode()
                    if fault in ('mode', 'moved'):
                        assert stat.S_IMODE(path.parent.stat().st_mode) == 0o755
                    if fault == 'mode':
                        assert path.is_file()
                    else:
                        assert not path.exists()
            done = run(stage, request)
            assert done.returncode == 0, done.stderr.decode()
            assert not path.exists() and held.is_file()
            assert stat.S_IMODE(path.parent.stat().st_mode) == stat.S_IMODE(path.parent.parent.stat().st_mode) == 0o555
            assert not list(root.glob('.offroot-delete-*'))
            rows = [json.loads(line) for line in (stage / 'delete.ndjson').read_bytes().splitlines()]
            assert rows[-1] == {'state': 'complete', 'count': 1}
            assert any(r['state'] == 'mode-restored' and r['path'] == 'source/.data' for r in rows)
        finally:
            path.parent.parent.chmod(0o755)
            path.parent.chmod(0o755)

    root, stage, path, held, request = case('foreign-directory')
    foreign = path.parent.stat().st_ino
    inspect = os.fstat

    def fake_owner(fd):
        st = inspect(fd)
        return SimpleNamespace(st_mode=st.st_mode, st_dev=st.st_dev, st_ino=st.st_ino, st_uid=st.st_uid + 1) if st.st_ino == foreign else st

    try:
        with patch.object(engine, 'boundary', return_value=(root, root.stat())), patch.object(engine, 'process_entries', return_value=[]),              patch.object(os, 'fstat', fake_owner), patch.object(os, 'fchmod') as chmod, refuses('directory identity changed or not owned'):
            engine.retire(request, stage)
        chmod.assert_not_called()
        assert path.is_file() and held.is_file()
        path.parent.parent.chmod(0o755)
        recovered = scratch / 'outside-approved-root'
        path.parent.chmod(0o755)
        path.parent.rename(recovered)
        recovered.chmod(0o555)
        path.parent.symlink_to(recovered)
        result = run(stage, request)
        assert result.returncode == 1 and b'operation=open-parent-no-follow errno=' in result.stderr
        assert stat.S_IMODE(recovered.stat().st_mode) == 0o555 and (recovered / path.name).is_file()
        recovered.chmod(0o755)
    finally:
        path.parent.parent.chmod(0o755)
        if not path.parent.is_symlink():
            path.parent.chmod(0o755)


def lfs(scratch, data, members):
    origin = scratch / 'private.git'
    relay.command(['git', 'init', '-q', '--bare', str(origin)])
    url = origin.as_uri()
    prefix = 'offroot/10.37.121.175/video-agent/fixture'
    # The fixture alone swaps the destination to a private local LFS transport.
    with patch.object(relay.archive, 'ORIGIN', url), patch.object(relay, 'ENDPOINT', 'Endpoint=' + url):
        writer = relay.Git(scratch / 'writer', 20)
        with data.open('rb') as f:
            parts = relay.split(writer, f, prefix, part_size=61)
        assert len(parts) > 1 and sum(r['size'] for r in parts) == data.stat().st_size and max(r['size'] for r in parts) <= 61
        metadata = dict(schema=1, prefix=prefix, parts=parts, members=members)
        commit = relay.publish(writer, prefix, metadata)
        with refuses('label already exists'):
            relay.publish(writer, prefix, metadata)
        reader = relay.Git(scratch / 'reader', 20)
        assert not any(reader.object(r).exists() for r in parts)
        original = relay.Git.result
        fetched = []

        def track_fetch(git, *args, **kwargs):
            if git is reader and args[:2] == ('lfs', 'fetch'):
                assert not any(reader.object(r).exists() for r in parts)
                fetched.append(args[3])
            return original(git, *args, **kwargs)

        with patch.object(relay.Git, 'result', track_fetch):
            assert relay.readback(reader, prefix, commit, expected=metadata) == metadata
        assert fetched == [f'{prefix}/{row["name"]}' for row in parts]
        assert not any(reader.object(r).exists() for r in parts)
        with refuses('independent LFS storage'):
            relay.readback(writer, prefix, commit, expected=metadata)
        with refuses('pinned commit'):
            relay.readback(relay.Git(scratch / 'wrong', 20), prefix, '0' * 40)
        local = reader.object(parts[0]); local.write_bytes(b'!' * parts[0]['size'])
        with refuses('part SHA-256 mismatch'):
            relay.checksummed(parts[0], local)



def grouped_lfs(scratch):
    payload = b'grouped archive fixture\n'
    tar = io.BytesIO()
    info = tarfile.TarInfo('run/output.txt')
    info.size = len(payload)
    with tarfile.open(fileobj=tar, mode='w') as stream:
        stream.addfile(info, io.BytesIO(payload))
    data = scratch / 'grouped.tar.zst'
    data.write_bytes(relay.command(['zstd', '-q', '-c'], data=tar.getvalue()).stdout)
    members = [dict(path=info.name, size=info.size, mode=info.mode, mtime=info.mtime, sha256=hashlib.sha256(payload).hexdigest())]
    origin = scratch / 'grouped.git'
    source = scratch / 'grouped-source'
    url = origin.as_uri()
    relay.command(['git', 'init', '-q', '--bare', str(origin)])
    relay.command(['git', 'init', '-q', '-b', 'runs', str(source)])
    def git(*args):
        return relay.command(['git', '-C', str(source), '-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', *args])
    (source / '.gitattributes').write_text('*.tar.zst filter=lfs diff=lfs merge=lfs -text\n')
    (source / 'old-receipt').write_text('never check out\n')
    git('add', '.'); git('commit', '-qm', 'seed'); git('push', '-q', url, 'runs')

    archive = relay.archive
    shared = scratch / 'grouped-shared'; (shared / 'archive').mkdir(parents=True)
    area = scratch / 'grouped-relay'; area.mkdir()
    # Match the local file transport rather than the production endpoint suffix.
    class Grouped(archive.GroupedArchive):
        def phase(self, _name, fn, *args, **kwargs):
            return fn(*args, **kwargs)

        def git(self, *args, **kwargs):
            if args == ('lfs', 'env'):
                assert f'Endpoint={url}' in super().git(*args, **kwargs).stdout.decode()
                return SimpleNamespace(stdout=f'Endpoint={archive.URL}.git/info/lfs (fixture)\n'.encode())
            check = kwargs.pop('check', True)
            result = super().git('-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', *args, check=False, **kwargs)
            assert not check or result.returncode == 0, result.stderr.decode()
            return result
        @contextmanager
        def compressed_group(self, _details):
            with data.open('rb') as stream:
                yield stream

    with patch.object(archive, 'ORIGIN', url):
        instance = Grouped(SimpleNamespace(root=None, shared=shared), {'host': 'fixture', 'target': 'unused', 'root': '/unused'}, area, scratch/'socket')
        instance.initialize_repo()
        assert not (instance.repo/'old-receipt').exists()
        path = 'fixture/groups/data.tar.zst'
        expected = {r['path']: r for r in members}
        instance.stage_group_payload(path, {}, expected)
        pointer = (instance.repo/path).read_bytes()
        assert len(pointer) < 200 and archive.LFS.fullmatch(pointer.decode())
        # Move the remote tip independently; the sparse rebase must not hydrate it.
        (source / 'new-receipt').write_text('never check out either\n')
        git('add', 'new-receipt'); git('commit', '-qm', 'advance'); git('push', '-q', url, 'runs')
        commit = instance.publish([path])
        assert instance.git('show', f'{commit}:{path}').stdout == pointer
        assert not (instance.repo/'new-receipt').exists() and not (instance.repo/'old-receipt').exists()
        pins = instance.verify_grouped({path: expected}, commit, {path})
        assert pins[path][0] == hashlib.sha256(data.read_bytes()).hexdigest()
        assert not any(p.is_file() for p in (instance.proofs/'lfs/objects').glob('*/*/*'))


def bounded_capture(scratch):
    rows = [{'path': name, 'pin': [0, 0, 0, 0, size]} for name, size in
            [('a/a', 5), ('a/b', 5), ('a/c', 5), ('b/a', 25), ('b/b', 0), ('b/c', 1), ('c/a', 1)]]
    assert list(relay.chunk_ranges(rows, 10, max_files=2)) == [(0, 2), (2, 3), (3, 4), (4, 6), (6, 7)]

    class TimeOut:
        timeout = 1
        def args(self, action, request):
            return [sys.executable, '-c', 'import sys; print("remote stderr", file=sys.stderr, flush=True); print("stream"); sys.exit(124)']

    path = scratch / 'timeout.log'
    with path.open('ab', buffering=0) as log, refuses('capture chunk=2 timed out after 1s (exit 124)'):
        def consume(stream):
            assert stream.readline() == b'stream\n'
            assert b'remote stderr' in path.read_bytes()
            return stream.read()
        relay.capture_stream(TimeOut(), {'chunk': 2}, log, consume)
    assert b'relay start chunk=2' in path.read_bytes() and b'timed out after 1s (exit 124)' in path.read_bytes()


def resume(scratch):
    source = scratch / 'chunked-source'
    source.mkdir()
    runner = scratch / 'chunked-runner'
    runner.mkdir()
    for name in 'abc':
        (source / f'{name}.txt').write_text(name * 15 + '\n')
    (source / 'd.txt').write_text('pass' + 'word: fixture-only\n')
    origin = scratch / 'chunks.git'
    relay.command(['git', 'init', '-q', '--bare', str(origin)])
    url = origin.as_uri()
    shared = scratch / 'shared'
    out = scratch / 'private-receipts'
    captures, uploads = [], []
    helper = """import errno,importlib.util,json,pathlib,sys
spec=importlib.util.spec_from_file_location('worker',sys.argv[1]); w=importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
req=json.loads(sys.argv[4]); p=pathlib.Path(req['source']); w.boundary=lambda _:(p,p.stat()); w.process_entries=lambda: ()
if sys.platform != 'linux' or req.get('fixtureFault'):
    def rename(old_fd,old,new_fd,new):
        if req.get('fixtureFault'):
            raise OSError(errno.EACCES, 'fixture rename failure')
        w.require(w.absent(new,new_fd), 'fixture rename destination exists')
        w.os.rename(old,new,src_dir_fd=old_fd,dst_dir_fd=new_fd)
    w.rename_noreplace=rename
try:
    getattr(w,sys.argv[2])(req,pathlib.Path(sys.argv[3]))
except w.Refused as e:
    print(e,file=sys.stderr)
    sys.exit(1)
"""

    class Host:
        fail = False

        def __init__(self, target, timeout):
            self.stage = '/tmp/devbox-offroot-' + '1' * 32
            self.timeout = timeout
        @property
        def workstage(self):
            return scratch / Path(self.stage).name
        def deploy(self, resume=False):
            self.workstage.mkdir(mode=0o700, exist_ok=resume)
        def args(self, action, request):
            if action == 'snapshot':
                captures.append(request['chunk'])
            if action == 'retire' and self.fail:
                request = dict(request, fixtureFault=True)
            return [sys.executable, '-B', '-c', helper, str(SCRIPTS / 'lib/devbox-offroot.py'), action,
                    str(self.workstage), json.dumps(request)]
        def read(self, name, check=True):
            try:
                return SimpleNamespace(stdout=(self.workstage / name).read_bytes(), returncode=0)
            except FileNotFoundError:
                if check:
                    raise
                return SimpleNamespace(stdout=b'', returncode=1)
        def seed_journal(self, name, raw):
            with (self.workstage / name).open('xb') as f:
                f.write(raw)
        def write_capture(self, raw):
            (self.workstage / 'capture.json').write_bytes(raw)
        def cleanup(self):
            shutil.rmtree(self.workstage)

    @contextmanager
    def lease(_shared, _args):
        yield {'target': 'fixture'}, [str(runner)]

    publish, readback = relay.publish, relay.readback
    def watch_publish(git, prefix, manifest):
        uploads.append(prefix)
        return publish(git, prefix, manifest)
    def interrupt_after_push(git, prefix, commit, expected):
        if prefix.endswith('/00001'):
            raise engine.Refused('fixture interruption after push')
        return readback(git, prefix, commit, expected)

    shared.mkdir()
    args = SimpleNamespace(host='10.37.121.175', project='video-agent', label='resume-fixture',
                           path=str(source), approval='fixture', out=out, scratch=scratch, timeout_min=1,
                           delete_after_verify=False, resume=False, chunk_gib=1)
    prefix = relay.stamp(args)
    with patch.object(relay.archive, 'ORIGIN', url), patch.object(relay, 'ENDPOINT', 'Endpoint=' + url), \
         patch.object(relay, 'lease', lease), patch.object(relay, 'SSH', Host), patch.object(relay, 'GIB', 18), \
         patch.object(relay, 'publish', watch_publish):
        with patch.object(relay, 'readback', interrupt_after_push), refuses('fixture interruption after push'):
            relay.ingest(args, shared)
        assert captures == [0, 1] and uploads == [relay.chunk_prefix(prefix, n) for n in [0, 1]]
        assert (out / 'chunks/00000/checkpoint.json').exists() and not (out / 'chunks/00001/checkpoint.json').exists()
        assert not (out / 'verified.json').exists() and not (shared / 'archive/index.ndjson').exists()
        args.resume = True
        args.chunk_gib = 2
        with refuses('resume request differs'):
            relay.ingest(args, shared)
        args.chunk_gib = 1
        relay.ingest(args, shared)
        (out / 'verified.json').unlink()  # Interrupted after ledger sync, before local readback.
        relay.ingest(args, shared)
        assert captures == [0, 1, 2, 3] and uploads == [relay.chunk_prefix(prefix, n) for n in range(3)]
        progress = (out / 'host-snapshot.log').read_text()
        assert 'resumed verified chunk=0' in progress and 'recovering published chunk=1' in progress
        assert 'capturedBytes=16 capturedFiles=1' in progress and 'captureMiBPerSec=' in progress
        verified = json.loads((out / 'verified.json').read_bytes())
        assert verified['memberCount'] == 3 and len(verified['snapshotChunks']) == 3
        assert verified['heldCount'] == 1
        parts = verified['snapshotParts']
        assert [p['name'] for p in parts] == [f'part-{i:04d}' for i in range(3)]
        assert len((shared / 'archive/index.ndjson').read_text().splitlines()) == 1
        restore = SimpleNamespace(**vars(args))
        restore.out, restore.commit = scratch / 'restored-chunks', verified['archiveCommit']
        prior = set(scratch.iterdir())
        relay.verify(restore)
        assert set(scratch.iterdir()) == prior and not restore.out.exists()
        relay.restore(restore)
        for name in 'abc':
            assert (restore.out / f'{name}.txt').read_bytes() == (source / f'{name}.txt').read_bytes()
        assert not (restore.out / 'd.txt').exists() and (source / 'd.txt').exists()
        (source / 'c.txt').write_text('source changed')
        with refuses('source inventory changed'):
            relay.ingest(args, shared)
        assert captures == [0, 1, 2, 3]

        def legacy_receipt(label, delete):
            args.label = label
            args.out = scratch / label
            args.out.mkdir(mode=0o700)
            args.delete_after_verify = delete
            state = args.out / 'chunks/00000'
            state.mkdir(mode=0o700, parents=True)
            (state / 'checkpoint.json').write_bytes(relay.json_bytes(dict(commit=None, manifest=dict(members=[], parts=[]))))
            (state / 'capture.json').write_bytes(relay.json_bytes(dict(members=[], held=[{'path': 'old.bin', 'reason': 'opaque-binary'}])))
            (args.out / 'inventory.json').write_bytes(b'legacy inventory\n')
            (args.out / 'request.json').write_bytes(relay.json_bytes(dict(schema=2, host=args.host, ownerProject=args.project,
                label=args.label, source=args.path, approval=args.approval, chunkGiB=args.chunk_gib, deleteAfterVerify=delete)))
            return state

        source = scratch / 'regenerable-only'
        (source / 'build').mkdir(parents=True)
        artifact = source / 'build/out.bin'
        artifact.write_bytes(b'\0rebuild me\xff')
        tool_link = source / 'build/tool'
        tool_link.symlink_to('missing')
        pipe = source / 'runtime.fifo'
        os.mkfifo(pipe)
        held = source / 'build/.env'
        held.write_text('synthetic placeholder')
        args.path = str(source)
        state = legacy_receipt('old-cannot-resume-local', False)
        (state / 'capture.json').write_text('{"members":[{}]}')
        with refuses('legacy receipt has archive or deletion evidence'):
            relay.ingest(args, shared)
        legacy_receipt('old-cannot-resume-remote', False)
        child = relay.chunk_prefix(relay.stamp(args), 0)
        relay.command(['git', '--git-dir', str(origin), 'update-ref', f'refs/heads/{child}', verified['archiveCommit']])
        with refuses('legacy receipt has archive or deletion evidence'):
            relay.ingest(args, shared)

        def refuse_readback(*_):
            raise engine.Refused('fixture independent manifest unreadable')

        # Without the flag, a manifest-only label is useful evidence but the file stays.
        legacy_receipt('old-regenerable-preview', False)
        relay.ingest(args, shared)
        assert artifact.exists() and tool_link.is_symlink() and pipe.is_fifo() and not (args.out / 'delete-intent.json').exists()

        legacy_receipt('old-regenerable-retire', True)
        with patch.object(relay, 'read_regenerable', refuse_readback), refuses('fixture independent manifest unreadable'):
            relay.ingest(args, shared)
        assert artifact.is_file() and held.is_file() and not (args.out / 'delete-intent.json').exists()
        assert (args.out / 'prior-screen/inventory.json').read_bytes() == b'legacy inventory\n'
        assert (args.out / 'prior-screen/chunks/00000/checkpoint.json').is_file()
        with patch.object(relay, 'registered', return_value=(None, [str(runner)])):
            relay.ingest(args, shared)
        retired = json.loads((args.out / 'verified.json').read_bytes())
        assert retired['memberCount'] == 0 and retired['regenerableCount'] == 3
        rows = []
        for entry in retired['regenerableManifests']:
            raw = (args.out / f'chunks/{entry["index"]:05d}/regenerable.ndjson').read_bytes()
            assert entry['sha256'] == hashlib.sha256(raw).hexdigest()
            rows.extend(map(json.loads, raw.splitlines()))
        assert rows == [dict(path='build/out.bin', size=12, rule='build-output'),
                        dict(path='build/tool', type='symlink', size=7, rule='build-output', target='missing'),
                        dict(path='runtime.fifo', type='fifo', size=0, rule='stale-runtime-artifact')]
        events = list(map(json.loads, (args.out / 'delete.ndjson').read_bytes().splitlines()))
        assert {e['path'] for e in events if e['state'] == 'absent' and e['kind'] == 'regenerable'} == {r['path'] for r in rows}
        assert not artifact.exists() and not tool_link.is_symlink() and not pipe.exists() and held.is_file()
        args.commit = retired['archiveCommit']
        relay.verify(args)
        assert uploads == [relay.chunk_prefix(prefix, n) for n in range(3)]

        # Exercise the exact controller recovery path, with verified archive and
        # manifest members, first using a live host journal and then a local seed.
        source = scratch / 'retirement-continuation'
        (source / 'read-only').mkdir(parents=True)
        archived = source / 'read-only/normal.txt'; archived.write_text('approved fixture')
        protected = source / 'read-only/.env'; protected.write_text('protected fixture')
        (source / 'build').mkdir()
        build = source / 'build/output'; build.write_text('rebuild fixture')
        archived.parent.chmod(0o555)
        args.path, args.label, args.out = str(source), 'resume-with-delete', scratch / 'continuation-receipt'
        args.resume = False
        with patch.object(relay, 'registered', return_value=(None, [str(runner)])):
            try:
                with patch.object(Host, 'fail', True), refuses('operation=rename-to-quarantine errno=EACCES'):
                    relay.ingest(args, shared)
                assert archived.is_file() and build.is_file() and stat.S_IMODE(archived.parent.stat().st_mode) == 0o555
                record = json.loads((args.out / 'verified.json').read_bytes())
                args.commit = '0' * 40
                with refuses('deletion intent binding differs'):
                    relay.resume_delete(args, shared)
                args.commit = record['archiveCommit']
                inventory = args.out / 'inventory.json'
                valid_inventory = inventory.read_bytes()
                inventory.write_bytes(valid_inventory + b' ')
                with refuses('approved inventory changed'):
                    relay.resume_delete(args, shared)
                inventory.write_bytes(valid_inventory)
                before = (list(captures), list(uploads))
                with patch.object(Host, 'fail', True), refuses('operation=rename-to-quarantine errno=EACCES'):
                    relay.resume_delete(args, shared)
                Host(None, 60).cleanup()  # Emulate expiry of the remote /tmp stage.
                relay.resume_delete(args, shared)
                assert before == (captures, uploads)
                assert not archived.exists() and not build.exists() and protected.exists()
                assert stat.S_IMODE(archived.parent.stat().st_mode) == 0o555
                deletion = json.loads((args.out / 'deleted.json').read_bytes())
                assert deletion['archiveCommit'] == args.commit and deletion['memberCount'] == deletion['regenerableCount'] == 1
                relay.resume_delete(args, shared)  # No second index append or unlink.
            finally:
                archived.parent.chmod(0o755)



with tempfile.TemporaryDirectory(prefix='offroot-fixture-') as directory:
    scratch = Path(directory).resolve()
    compressed, members = core(scratch)
    bounded_capture(scratch)
    retirement_recovery(scratch)
    if sys.argv[1:] == ['--lfs']:
        lfs(scratch, compressed, members)
        grouped_lfs(scratch)
        resume(scratch)
        print('off-root LFS transport and independent readback passed')
print('off-root archive: scope, credential holds, independent LFS multipart readback, restore, and Linux journal checks')
