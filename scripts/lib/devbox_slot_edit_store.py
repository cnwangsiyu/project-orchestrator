# Embedded by both archive readers and the remote slot capture code.
import contextlib, fcntl, hashlib, os, pathlib, re, stat, tempfile


def slot_patch_path(path):
    return (path.parent.name == 'slot-edits' and path.parents[2].name == 'runs'
            and re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', path.parents[1].name)
            and re.fullmatch(r'[a-f0-9]{16}-[a-f0-9]{32}\.(?:index\.)?patch', path.name))


def slot_patch_sidecar(path):
    return path.with_name('.'+path.name+'.sha256')


def slot_patch_link(path, info):
    if not slot_patch_path(path) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o400:
        return None
    fd = os.open(slot_patch_sidecar(path), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as digest_file:
        sidecar = os.fstat(fd)
        if (not stat.S_ISREG(sidecar.st_mode) or sidecar.st_uid != info.st_uid or sidecar.st_nlink != 1
                or sidecar.st_size != 65):
            return None
        raw = digest_file.read(65)
    if not re.fullmatch(rb'[a-f0-9]{64}\n', raw):
        return None
    digest = raw[:64].decode()
    obj = slot_patch_object(path, digest)
    return digest if obj.resolve(strict=True) == obj and os.path.samestat(info, obj.lstat()) else None


def slot_patch_object(path, digest):
    if not slot_patch_path(path) or not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ValueError('unsafe slot patch object identity')
    return path.parents[3]/'slot-edit-objects'/digest[:2]/digest


def slot_patch_sync(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)


@contextlib.contextmanager
def slot_patch_claim(obj, create=False):
    if create:
        for directory in (obj.parent.parent, obj.parent):
            directory.mkdir(mode=0o700, exist_ok=True)
            if directory.resolve() != directory:
                raise ValueError('unsafe slot patch store directory')
    if obj.parent.resolve(strict=True) != obj.parent:
        raise ValueError('unsafe slot patch store directory')
    fd = os.open(obj.parent/'.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, 'rb') as lock:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid():
            raise ValueError('unsafe slot patch store lock')
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def slot_patch_check(path, info, digest):
    # A legacy single-link patch is still valid. A shared inode is admitted only
    # if the verified digest also identifies that inode in the private store.
    if info.st_nlink == 1:
        return
    if slot_patch_link(path, info) != digest:
        raise ValueError('shared slot patch does not match its object')


def slot_patch_publish(path):
    path = path.parent.resolve(strict=True)/path.name
    if not slot_patch_path(path):
        return  # Older callers may not yet have a UUID-based run directory.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ValueError('unsafe new slot patch')
        digest = hashlib.file_digest(source, 'sha256').hexdigest()
        if os.fstat(fd).st_ctime_ns != info.st_ctime_ns or not os.path.samestat(info, path.lstat()):
            raise ValueError('new slot patch changed while hashing')
        os.fchmod(fd, 0o400)
        os.fsync(source.fileno())
    with slot_patch_sidecar(path).open('x') as sidecar:
        os.fchmod(sidecar.fileno(), 0o600)
        sidecar.write(digest+'\n')
        sidecar.flush()
        os.fsync(sidecar.fileno())
    slot_patch_sync(path.parent)
    obj = slot_patch_object(path, digest)
    with slot_patch_claim(obj, create=True):
        try:
            os.link(path, obj, follow_symlinks=False)
        except FileExistsError:
            fd = os.open(obj, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as stored:
                old = os.fstat(fd)
                if (not stat.S_ISREG(old.st_mode) or old.st_uid != info.st_uid or stat.S_IMODE(old.st_mode) != 0o400
                        or old.st_size != info.st_size or hashlib.file_digest(stored, 'sha256').hexdigest() != digest):
                    raise ValueError('invalid existing slot patch object')
            # Replace only our newly captured alias. On an interruption before
            # replacement, that independent original remains available.
            with tempfile.TemporaryDirectory(prefix='.dedupe-', dir=path.parent) as scratch:
                link = pathlib.Path(scratch)/'patch'
                os.link(obj, link, follow_symlinks=False)
                os.replace(link, path)
        slot_patch_sync(obj.parent)
        slot_patch_sync(path.parent)


def slot_patch_unlink(path, info, digest):
    """Remove an already-verified alias; report physical bytes released."""
    if not os.path.samestat(info, path.lstat()) or path.stat().st_ctime_ns != info.st_ctime_ns:
        raise ValueError('slot patch changed before retirement')
    if info.st_nlink == 1:
        path.unlink()
        if slot_patch_path(path): slot_patch_sidecar(path).unlink(missing_ok=True)
        return info.st_blocks * 512
    obj = slot_patch_object(path, digest)
    with slot_patch_claim(obj):
        current = path.lstat()
        if not os.path.samestat(info, current) or info.st_ctime_ns != current.st_ctime_ns:
            raise ValueError('shared slot patch changed before retirement')
        slot_patch_check(path, current, digest)
        path.unlink()
        slot_patch_sidecar(path).unlink(missing_ok=True)
        # The canonical link keeps duplicates available while any live or
        # pending run still references the inode. Only the last release frees it.
        if obj.stat().st_nlink == 1:
            obj.unlink()
            slot_patch_sync(obj.parent)
            return info.st_blocks * 512
        return 0
