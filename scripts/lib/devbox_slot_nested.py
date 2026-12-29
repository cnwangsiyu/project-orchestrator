
# Untracked Git repositories that an earlier job left inside a slot checkout.
# `git clean -fd` skips them by design, so they would keep the slot dirty.
# Embedded after devbox_slot_edit_store.py (fcntl, hashlib, os, pathlib, re, stat) and devbox_nested_usage.py.
import shutil, uuid


def nested_git(root, *args):
    env = dict(os.environ, GIT_NO_LAZY_FETCH='1', GIT_OPTIONAL_LOCKS='0', GIT_NO_REPLACE_OBJECTS='1',
               GIT_TERMINAL_PROMPT='0', LC_ALL='C')
    return subprocess.check_output(['git', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', '-C', str(root), *args],
                                   env=env, stderr=subprocess.DEVNULL, timeout=120)


# Cleaning and the dirty check must exempt the same paths: `.data/` of the slot root at every depth. When another
# commit no longer ignores a nested one, it can be the only copy of a job's output.
SLOT_KEEP = ('-e', '.data/')


def nested_roots(tree, ws, skip):
    """Outermost untracked, nonignored repositories. Never enters registered modules or .data."""
    keep = ['-x', SLOT_KEEP[1]] if tree == ws else []
    roots, tracked = [], {}
    for raw in slot_git(tree, 'ls-files', '--others', '--exclude-standard', *keep, '-z').split(b'\0'):
        parts = pathlib.PurePosixPath(os.fsdecode(raw)).parts
        # Git prints a repository as `name/`. One without a commit can be listed file by file.
        for depth in range(1, len(parts)+(1 if raw.endswith(b'/') else 0)):
            root = tree.joinpath(*parts[:depth])
            if root in skip or root in roots: break
            if not os.path.lexists(root/'.git'): continue
            if root not in tracked:
                tracked[root] = bool(slot_git(tree, 'ls-files', '-z', '--', ':(literal)'+'/'.join(parts[:depth])))
            if not tracked[root]:
                roots.append(root)
                break
    return roots


def nested_scan(root):
    """Return (bytes, every .git entry). Does not follow symlinks."""
    if root.resolve() != root or root.is_symlink() or (root/'.git').is_symlink():
        raise ValueError('symlink refused')
    base = root.lstat()
    size, gits = 0, []
    def fail(error): raise error
    for directory, names, files in os.walk(root, onerror=fail):
        directory = pathlib.Path(directory)
        for path in [directory]+[directory/name for name in names+files]:
            info = path.lstat()
            if info.st_uid != os.getuid(): raise ValueError('contains files of another user')
            if info.st_dev != base.st_dev: raise ValueError('contains another filesystem')
            if path == directory or not stat.S_ISDIR(info.st_mode): size += info.st_blocks*512
        if '.git' in names+files: gits.append(directory/'.git')
    return size, gits


def nested_remote(url):
    if '::' in url: return False
    found = re.match(r'(?:https?|ssh|git)://(?:[^/@]*@)?(\[[^\]]*\]|[^/:]+)', url)
    if not found:
        if '://' in url: return False
        found = re.match(r'(?:[^/@:]+@)?([^/:@]+):.', url)
    return bool(found) and not re.fullmatch(r'localhost|127\..*|0\.0\.0\.0|\[::1\]', found[1], re.I)


def nested_keep_reason(root, gits):
    """None only if every commit is on a network remote and no file content was edited or added."""
    marker = root/'.git'
    if not stat.S_ISDIR(marker.lstat().st_mode): return 'its Git directory is elsewhere'
    if gits != [marker]: return 'contains other repositories'
    if any(path.is_symlink() for path in marker.iterdir()): return 'its Git directory has symlinks'
    if any((marker/name).is_dir() and any((marker/name).iterdir()) for name in ('worktrees', 'modules')):
        return 'its Git directory serves other checkouts'
    try:
        if pathlib.Path(os.fsdecode(nested_git(root, 'rev-parse', '--show-toplevel')).rstrip('\n')) != root:
            return 'unreadable repository'
        for row in nested_git(root, 'ls-files', '-v', '-z').split(b'\0'):
            if row[:1] in (b'h', b's', b'S') and os.path.lexists(root/os.fsdecode(row[2:])): return 'hidden index entries'
        # The runner itself deletes tracked files here. A deletion holds no content of its own.
        for row in nested_git(root, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all',
                              '--ignore-submodules=none').split(b'\0'):
            if row and set(row[:2]) - set(b' D'): return 'local edits or untracked files'
        try: urls = nested_git(root, 'config', '--local', '-z', '--get-regexp', r'^remote\..*\.url$').split(b'\0')
        except subprocess.CalledProcessError as error:
            if error.returncode != 1: raise
            urls = []
        kinds = {}
        for row in filter(None, urls):
            key, _, url = os.fsdecode(row).partition('\n')
            kinds.setdefault(key[len('remote.'):-len('.url')], []).append(nested_remote(url))
        remotes = ['--remotes='+name for name, network in kinds.items() if all(network)]
        # --all includes stashes, tags, notes and HEAD; --reflog includes commits no branch names any more.
        if nested_git(root, 'rev-list', '--max-count=1', '--all', '--reflog', *(['--not', *remotes] if remotes else [])):
            return 'commits that are not on a network remote ref'
    except (OSError, ValueError, subprocess.SubprocessError):
        return 'unreadable repository'


def nested_quarantine(root, ws, d, size, reason):
    """Move the repository out of the checkout. Entries are never expired: each may be the only copy."""
    store = ws.parents[3]/'nested-quarantine'
    store.mkdir(mode=0o700, exist_ok=True)
    info, source = store.lstat(), root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or store.resolve() != store:
        raise ValueError('unsafe quarantine directory')
    if info.st_dev != source.st_dev: raise ValueError('quarantine is on another disk')
    with os.fdopen(os.open(store/'.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600), 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        use = nested_usage(store)
        if use['entries'] >= NESTED_ENTRIES or use['bytes']+size > NESTED_BYTES:
            raise ValueError(f'quarantine full: {use["entries"]} entries, {use["bytes"]} bytes in {store}')
        record = store/(time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())+'-'+uuid.uuid4().hex[:12])
        record.mkdir(mode=0o700)
        with (record/'source.json').open('x') as out:
            os.fchmod(out.fileno(), 0o600)
            json.dump({'version': 1, 'path': str(root), 'workspace': str(ws), 'slot': d['slot'], 'reason': reason, 'bytes': size,
                       'at': time.time(), 'previousOwner': d.get('previousOwner') or {}}, out)
            out.flush()
            os.fsync(out.fileno())
        slot_patch_sync(record)
        slot_patch_sync(store)
        if not os.path.samestat(source, root.lstat()): raise ValueError('changed before quarantine')
        os.rename(root, record/'payload')
        slot_patch_sync(record)
        slot_patch_sync(root.parent)
    return str(record)


def nested_warn(ws):
    try: use = nested_usage(ws.parents[3]/'nested-quarantine')
    except (OSError, ValueError, KeyError): return  # A damaged receipt already stops the next quarantine move, with its reason.
    if use['overHalf']: print(json.dumps({'quarantine': use}), flush=True)


def slot_clear_nested(trees, ws, d, skip=()):
    skip, found = set(skip) | set(trees), []
    for tree in trees:
        for root in nested_roots(tree, ws, skip):
            row = {'path': root.relative_to(ws).as_posix(), 'action': 'left'}
            found.append((root, row))
            try: row['bytes'], row['gits'] = nested_scan(root)
            except (OSError, ValueError) as error: row['reason'] = str(error)
    # Removing one repository could strand objects that a sibling borrows from it.
    borrowed = any(os.path.lexists(git/'objects/info/alternates') for _, row in found for git in row.get('gits', []))
    for root, row in found:
        gits = row.pop('gits', None)
        if gits is None: continue
        try:
            reason = 'a repository here borrows objects' if borrowed else nested_keep_reason(root, gits)
            if reason:
                row['reason'] = reason
                row['quarantine'] = nested_quarantine(root, ws, d, row['bytes'], reason)
                row['action'] = 'quarantined'
            else:
                shutil.rmtree(root)
                row.update(action='removed', reason='every commit is on a network remote ref; no edits')
        except (OSError, ValueError, KeyError) as error:
            row['reason'] = str(error)
    if found: print(json.dumps({'nested': [row for _, row in found]}), flush=True)
    return bool(found)


def slot_clean(tree, *args):
    # Exit 1 means that some path could not be removed. The dirty check then names it.
    result = subprocess.run(['git', '-c', 'submodule.recurse=false', '-C', str(tree), 'clean', '-fd', '-q', *args],
                            stdout=subprocess.DEVNULL, timeout=slot_timeout())
    if result.returncode not in (0, 1): raise RuntimeError('git clean failed in '+slot_display(tree))


def slot_refuse_dirty(label, tree, names):
    if not names: return
    ws = pathlib.Path(d['workspace']).resolve()
    prefix = '' if tree == ws else tree.relative_to(ws).as_posix()+'/'
    names = list(dict.fromkeys(prefix+name for name in names))
    print(json.dumps({'dirty': {'paths': names[:10], 'total': len(names)}}), flush=True)
    more = f' and {len(names)-10} more' if len(names) > 10 else ''
    raise RuntimeError(f'{label}: {slot_display(tree)}; left: '+', '.join(json.dumps(name) for name in names[:10])+more)


def slot_leftovers(ws):
    """What is left after the slot root was reset and cleaned with SLOT_KEEP."""
    untracked = slot_git(ws, 'ls-files', '--others', '--exclude-standard', '-x', SLOT_KEEP[1], '--directory', '--no-empty-directory', '-z')
    return slot_status(ws, '--untracked-files=no')+[os.fsdecode(name) for name in untracked.split(b'\0') if name]


def slot_status(tree, *args):
    rows = slot_git(tree, 'status', '--porcelain', '-z', '--no-renames', '--ignore-submodules=all', *args)
    return [os.fsdecode(row[3:]) for row in rows.split(b'\0') if row]
