"""Stage a pinned IPA and expose its one Payload app to CoreDevice."""
import hashlib
import json
import os
import pathlib
import shutil
import stat
import sys
import unicodedata
import zipfile


def unpack(source, directory, pin):
    staged = directory / 'source.ipa'
    # Hash the private copy, not the caller's path a second time. Nothing from
    # the archive is interpreted until the copied bytes match the supplied pin.
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as original, staged.open('xb') as output:
        info = os.fstat(original.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 8 * 1024**3:
            raise ValueError('invalid IPA file')
        digest, remaining = hashlib.sha256(), info.st_size
        while remaining:
            chunk = original.read(min(remaining, 1024**2))
            if not chunk:
                raise ValueError('short IPA')
            remaining -= len(chunk)
            digest.update(chunk)
            output.write(chunk)
        if original.read(1) or digest.hexdigest() != pin:
            raise ValueError('wrong IPA digest')

    with zipfile.ZipFile(staged) as archive:
        entries, spellings, apps = {}, {}, set()
        for item in archive.infolist():
            name = item.orig_filename.removesuffix('/')
            parts = tuple(name.split('/'))
            if (not name.isprintable() or '\\' in name or name.startswith('__MACOSX/')
                    or any(p in ('', '.', '..') or p.startswith('._') for p in parts)):
                raise ValueError('invalid IPA entry path')
            if parts in entries:
                raise ValueError('duplicate IPA entry')
            entries[parts] = item
            for length in range(1, len(parts) + 1):
                prefix = parts[:length]
                folded = unicodedata.normalize('NFD', '/'.join(prefix)).casefold()
                if spellings.setdefault(folded, prefix) != prefix:
                    raise ValueError('ambiguous IPA entry')
            if len(parts) >= 2 and parts[0] == 'Payload' and parts[1].endswith('.app'):
                apps.add(parts[:2])
        if len(apps) != 1:
            raise ValueError('expected one Payload app')
        root = apps.pop()
        if root in entries and not entries[root].is_dir():
            raise ValueError('application root must be a directory')
        app = directory.joinpath(*root)
        files = {p: item for p, item in entries.items() if len(p) > 2 and p[:2] == root}
        if sum(item.file_size for item in files.values()) > 8 * 1024**3:
            raise ValueError('IPA payload too large')
        links = {}
        for parts, item in files.items():
            mode = item.external_attr >> 16
            kind = stat.S_IFMT(mode)
            allowed = (0, stat.S_IFDIR) if item.is_dir() else (0, stat.S_IFREG, stat.S_IFLNK)
            if kind not in allowed:
                raise ValueError('unexpected IPA entry type')
            if kind == stat.S_IFLNK:
                if item.file_size > 4096:
                    raise ValueError('oversize IPA link')
                target = archive.read(item).decode('utf-8')
                if not target.isprintable() or '\\' in target or target.startswith('/'):
                    raise ValueError('invalid IPA link')
                links[parts] = target
        for parts, item in files.items():
            if any(prefix in files and not files[prefix].is_dir()
                   for prefix in (parts[:i] for i in range(3, len(parts)))):
                raise ValueError('non-directory IPA entry has children')
            dest = directory.joinpath(*parts)
            if parts in links:
                continue
            if item.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.open(item) as data, dest.open('xb') as output:
                    shutil.copyfileobj(data, output)
                dest.chmod((item.external_attr >> 16) & 0o777 or 0o644)
        for parts, target in links.items():
            dest = directory.joinpath(*parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.symlink_to(target)
        for parts in links:
            if not directory.joinpath(*parts).resolve(strict=True).is_relative_to(app):
                raise ValueError('IPA link escapes application')
        info = app / 'Info.plist'
        if info.is_symlink() or not info.is_file():
            raise ValueError('expected an application Info.plist')
    staged.unlink()
    return app


if __name__ == '__main__':
    if sys.argv[1:] == ['--help'] or len(sys.argv) != 4:
        help_requested = sys.argv[1:] == ['--help']
        print('usage: device-core-ipa.py SOURCE DIRECTORY SHA256',
              file=sys.stdout if help_requested else sys.stderr)
        sys.exit(0 if help_requested else 2)
    os.umask(0o022)
    try:
        print(json.dumps(str(unpack(sys.argv[1], pathlib.Path(sys.argv[2]), sys.argv[3]))))
    except (ValueError, FileNotFoundError, RuntimeError, zipfile.BadZipFile):
        # The caller owns and cleans up the private directory, including on timeout.
        sys.exit(2)
    except OSError:
        sys.exit(1)
