"""Synthetic off-root trees and a local Git/LFS archive; no real hosts or credentials."""
from contextlib import contextmanager
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import os
import shutil
import subprocess
import sys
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
    target = dirty / 'report.txt'; target.write_text('off-root sample\n'); target.chmod(0o640)
    link = source / 'outside'; link.symlink_to(live)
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
        with patch.object(engine.os, 'getpid', return_value=0), patch.object(engine, 'process_entries', return_value=[proc]), patch.object(Path, 'iterdir', denied):
            assert engine.idle(source) == {int(proc.name)}
    result = capture(source, runner, stage, compressed)
    assert result.returncode == 0, result.stderr.decode()
    contents = (stage / 'capture.json').read_bytes()
    plan = relay.read_capture(contents)
    assert plan['uncheckablePids'] == []
    assert {x['path'] for x in plan['members']} == {'nested/report.txt', 'safe.zip'}
    holds = {r['path']: r['reason'] for r in plan['held']}
    assert holds == {'.env': 'protected-path', 'capsule.zip': 'protected-container-path', 'log.txt': 'protected-content', 'outside': 'unsupported-link-or-special-file'}
    assert b'fixture-value-never-uploaded' not in contents
    engine.verify_tar([compressed], plan['members'])
    with refuses('archive member SHA-256 mismatch'):
        engine.verify_tar([compressed], [dict(r, sha256='0' * 64) for r in plan['members']])
    restored = scratch / 'restored'; restored.mkdir()
    engine.verify_tar([compressed], plan['members'], restored)
    verify_no_mutation(restored / 'nested/report.txt', b'off-root sample\n')
    assert (restored / 'nested/report.txt').stat().st_mode & 0o777 == 0o640
    assert not (restored / '.env').exists()
    if sys.platform == 'linux' and os.getuid() != 0:
        deletion = dict(request, commit='1' * 40, captureSha256=hashlib.sha256(contents).hexdigest())
        with refuses('deletion capture identity mismatch'):
            engine.retire(dict(deletion, captureSha256='0' * 64), stage)
        with patch.object(engine, 'process_entries', return_value=[]):
            engine.retire(deletion, stage)
        journal = [json.loads(l) for l in (stage / 'delete.ndjson').read_text().splitlines()]
        assert [row.get('path') for row in journal if row['state'] == 'absent'] == ['nested/report.txt', 'safe.zip']
        assert journal[0]['uncheckablePids'] == []
        assert journal[-1] == {'count': 2, 'state': 'complete'}
        assert not target.exists() and not (source / 'safe.zip').exists() and secret.is_file() and hold.is_file() and link.is_symlink()
        target.write_text('second capture\n')
        stage2 = scratch / 'again'
        done = capture(source, runner, stage2, compressed.with_suffix('.another'))
        assert done.returncode == 0, done.stderr.decode()
        target.write_text('changed after capture\n')
        with patch.object(engine, 'process_entries', return_value=[]), refuses('deletion member changed'):
            engine.retire(dict(request, commit='1' * 40, captureSha256=hashlib.sha256((stage2 / 'capture.json').read_bytes()).hexdigest()), stage2)
        verify_no_mutation(target, b'changed after capture\n')
        assert '"state":"complete"' not in (stage2 / 'delete.ndjson').read_text()
    return compressed, plan['members']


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
        def diagnostic(git, *args, **kwargs):
            result = original(git, *args, **kwargs, check=False)
            if result.returncode and kwargs.get('check', True):
                raise AssertionError(result.stderr.decode())
            return result
        original = relay.Git.result
        with patch.object(relay.Git, 'result', diagnostic):
            assert relay.readback(reader, prefix, commit, expected=metadata) == metadata
        with refuses('independent LFS storage'):
            relay.readback(reader, prefix, commit, expected=metadata)
        with refuses('pinned commit'):
            relay.readback(relay.Git(scratch / 'wrong', 20), prefix, '0' * 40)
        local = reader.object(parts[0]); local.chmod(0o600); local.write_bytes(b'!' * parts[0]['size'])
        with refuses('part SHA-256 mismatch'):
            relay.checksummed(parts[0], local)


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
    helper = """import importlib.util,json,pathlib,sys
spec=importlib.util.spec_from_file_location('worker',sys.argv[1]); w=importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
req=json.loads(sys.argv[4]); p=pathlib.Path(req['source']); w.boundary=lambda _:(p,p.stat()); w.process_entries=lambda: ()
getattr(w,sys.argv[2])(req,pathlib.Path(sys.argv[3]))
"""

    class Host:
        def __init__(self, target, timeout):
            self.stage = scratch / 'stage'
            self.timeout = timeout
        def deploy(self):
            self.stage.mkdir(mode=0o700)
        def args(self, action, request):
            if action == 'snapshot':
                captures.append(request['chunk'])
            return [sys.executable, '-B', '-c', helper, str(SCRIPTS / 'lib/devbox-offroot.py'), action,
                    str(self.stage), json.dumps(request)]
        def read(self, name):
            return SimpleNamespace(stdout=(self.stage / name).read_bytes())
        def cleanup(self):
            shutil.rmtree(self.stage)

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
        relay.restore(restore)
        for name in 'abc':
            assert (restore.out / f'{name}.txt').read_bytes() == (source / f'{name}.txt').read_bytes()
        assert not (restore.out / 'd.txt').exists() and (source / 'd.txt').exists()
        (source / 'c.txt').write_text('source changed')
        with refuses('source inventory changed'):
            relay.ingest(args, shared)
        assert captures == [0, 1, 2, 3]


with tempfile.TemporaryDirectory(prefix='offroot-fixture-') as directory:
    scratch = Path(directory).resolve()
    compressed, members = core(scratch)
    bounded_capture(scratch)
    if sys.argv[1:] == ['--lfs']:
        lfs(scratch, compressed, members)
        resume(scratch)
        print('off-root LFS transport and independent readback passed')
print('off-root archive: scope, credential holds, independent LFS multipart readback, restore, and Linux journal checks')
