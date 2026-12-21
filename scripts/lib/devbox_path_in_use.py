"""Linux process check for deletion under an exclusive lease and producer lock."""

import os
from pathlib import Path


def _path_process_status(proc):
    fields = dict(line.split(':', 1) for line in (proc/'status').read_text().splitlines() if ':' in line)
    return (int(fields['Uid'].split()[1]), int(fields['PPid']), fields['Name'].strip(),
            fields['State'].split()[0], fields.get('Kthread', '').strip() == '1')


def _path_session_helper(proc, identity):
    uid, ppid, name, _, _ = identity
    if ppid <= 1 or name not in {'sshd', 'sshd-session', '(sd-pam)'}:
        return False
    parent = proc.parent/str(ppid)
    try:
        parent_uid, _, parent_name, _, _ = _path_process_status(parent)
        if name in {'sshd', 'sshd-session'}:
            return parent_uid == 0 and parent_name in {'sshd', 'sshd-session'}
        return (parent_uid == uid and parent_name == 'systemd'
                and os.readlink(parent/'exe') in {'/lib/systemd/systemd', '/usr/lib/systemd/systemd'})
    except (OSError, ValueError, KeyError, IndexError):
        return False


def path_in_use(paths, proc_root=Path('/proc')):
    """Return true for a reference or uncertainty about an owned process.

    Never read process argv, environment or descriptor contents. This is a
    point-in-time check, not a substitute for preventing new work at the source.
    """
    bases = tuple(Path(path).resolve() for path in paths)
    if not bases:
        return False

    def matches(value):
        if not value.startswith('/'):
            return False
        target = Path(value.removesuffix(' (deleted)')).resolve()
        return any(target.is_relative_to(base) for base in bases)

    try:
        processes = list(proc_root.iterdir())
    except OSError:
        return True
    for proc in processes:
        if not proc.name.isascii() or not proc.name.isdecimal():
            continue
        try:
            identity = _path_process_status(proc)
        except (OSError, ValueError, KeyError, IndexError):
            try:
                proc.lstat()
            except (FileNotFoundError, ProcessLookupError):
                continue
            except OSError:
                pass
            return True  # The proc inode owner can differ from the effective UID.
        uid, _, _, state, kernel = identity
        if state == 'Z' or kernel:
            continue
        unreadable = False

        # A denied link must not hide a positive from another link on this PID.
        for link in (proc/'cwd', proc/'root', proc/'exe'):
            try:
                if matches(os.readlink(link)):
                    return True
            except (FileNotFoundError, ProcessLookupError):
                continue
            except (OSError, RuntimeError, ValueError):
                unreadable = True
        try:
            for fd in (proc/'fd').iterdir():
                try:
                    if matches(os.readlink(fd)):
                        return True
                except (FileNotFoundError, ProcessLookupError):
                    continue  # The descriptor was closed during the scan.
                except (OSError, RuntimeError, ValueError):
                    unreadable = True
        except OSError:
            unreadable = True
        try:
            with (proc/'maps').open(errors='surrogateescape') as stream:
                for line in stream:
                    fields = line.rstrip('\n').split(None, 5)
                    if len(fields) == 6 and matches(fields[5]):
                        return True
        except (OSError, RuntimeError, ValueError):
            unreadable = True
        if not unreadable or uid != os.geteuid():
            continue
        try:
            proc.lstat()
        except (FileNotFoundError, ProcessLookupError):
            continue
        except OSError:
            return True
        # Only identifiable OS session plumbing is exempt, and only from
        # unreadability, never from a readable reference to the deletion path.
        if not _path_session_helper(proc, identity):
            return True
    return False
