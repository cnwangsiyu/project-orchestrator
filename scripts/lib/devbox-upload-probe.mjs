export const uploadProbePython = `import hashlib, subprocess, re
root=pathlib.Path(d['root']); probe=root/'scratch'/'upload-probes'/d['id']
if not re.fullmatch('[a-f0-9-]{36}',d['id']): raise RuntimeError('invalid probe identity')
for part in [probe,*probe.parents]:
    if part==root: break
    if part.is_symlink(): raise RuntimeError('probe symlink refused')
owner=probe/'.probe-owner'
if owner.is_symlink(): raise RuntimeError('probe owner symlink refused')
if d['mode']=='cleanup':
    if probe.exists():
        if not owner.is_file() or owner.read_text()!=d['id']: raise RuntimeError('probe owner mismatch')
        subprocess.run(['bash','-c','probe_dir="$1"; rm -rf -- "\u0024{probe_dir:?}"; test ! -e "$probe_dir"','probe-cleanup',str(probe)],check=True)
    print(json.dumps({'clean':not probe.exists()})); sys.exit(0)
probe.mkdir(parents=True,exist_ok=True,mode=0o700)
if owner.exists() and owner.read_text()!=d['id']: raise RuntimeError('probe owner mismatch')
owner.write_text(d['id'])
file=probe/('disk-test' if d['mode']=='disk' else 'upload-test')
if file.exists(): raise RuntimeError('probe test file already exists')
read_sec=write_sec=sync_sec=0; received=0; h=hashlib.sha256(); start=time.monotonic()
with file.open('xb') as out:
    remaining=d['bytes']
    while remaining:
        before=time.monotonic()
        chunk=bytes(min(1048576,remaining)) if d['mode']=='disk' else sys.stdin.buffer.read(min(1048576,remaining))
        read_sec+=time.monotonic()-before
        if not chunk: raise RuntimeError('probe short input')
        before=time.monotonic(); out.write(chunk); write_sec+=time.monotonic()-before
        h.update(chunk); received+=len(chunk); remaining-=len(chunk)
    before=time.monotonic(); out.flush(); os.fsync(out.fileno()); sync_sec+=time.monotonic()-before
print(json.dumps({'bytes':received,'seconds':time.monotonic()-start,'readSec':read_sec,'writeSec':write_sec,'syncSec':sync_sec,'sha256':h.hexdigest()}))
`;
