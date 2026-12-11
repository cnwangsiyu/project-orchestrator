"""Stage the exact card-pinned IPA without extracting an app or signing it."""
import hashlib
import json
import os
import pathlib
import plistlib
import re
import stat
import sys
import zipfile


UNATTENDED = b'TTK_UNATTENDED_TEST'
MACH = {bytes.fromhex(x) for x in ('feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca')}


def has_unattended_marker(archive, prefix, binary):
    # Match the kit's iOS compiled marker, not Info.plist, resources or signing material.
    framework = re.compile(re.escape(prefix) + r'Frameworks/(?:(?P<name>[^/]+)\.framework/(?P=name)|[^/]+\.dylib)')
    remaining = 2 * 1024**3
    for item in [binary, *(entry for entry in archive.infolist() if framework.fullmatch(entry.filename))]:
        if item.file_size < 28 or item.is_dir() or stat.S_ISLNK(item.external_attr >> 16):
            continue
        with archive.open(item) as stream:
            if stream.read(4) not in MACH:
                continue
            if item.file_size > remaining:
                return False
            remaining -= item.file_size
            overlap = b''
            while True:
                chunk = stream.read(1024**2)
                if not chunk:
                    break
                if UNATTENDED in overlap + chunk:
                    return True
                overlap = chunk[-len(UNATTENDED) + 1:]
    return False


def stage(source, destination, pin):
    if not source.endswith('.ipa') or os.path.realpath(source) != source:
        raise ValueError('expected a canonical IPA path')
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as original:
        info = os.fstat(original.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 2 * 1024**3:
            raise ValueError('expected a bounded IPA file')
        digest, remaining = hashlib.sha256(), info.st_size
        with open(destination, 'xb') as staged:
            while remaining:
                chunk = original.read(min(remaining, 1024**2))
                if not chunk:
                    raise ValueError('short input')
                remaining -= len(chunk)
                digest.update(chunk)
                staged.write(chunk)
            if original.read(1) or digest.hexdigest() != pin:
                raise ValueError('input does not match card pin')

    with zipfile.ZipFile(destination) as archive:
        entries = {}
        for item in archive.infolist():
            name = item.orig_filename.rstrip('/')
            if (name.casefold() in entries or '\\' in name or '\x00' in name
                    or any(part in ('', '.', '..') for part in name.split('/'))):
                raise ValueError('ambiguous IPA archive')
            entries[name.casefold()] = item
        apps = set()
        for name in entries:
            parts = name.split('/')
            for i, part in enumerate(parts):
                if part.endswith('.app'):
                    if i != 1 or parts[0] != 'payload':
                        raise ValueError('nested or non-payload apps are not supported')
                    apps.add('/'.join(parts[:i + 1]))
        if len(apps) != 1:
            raise ValueError('expected one payload app')
        info = entries[apps.pop() + '/info.plist']
        if (not re.fullmatch(r'Payload/[^/]+\.app/Info\.plist', info.orig_filename)
                or info.file_size > 1024**2 or stat.S_ISLNK(info.external_attr >> 16)):
            raise ValueError('unusable IPA Info.plist')
        plist = plistlib.loads(archive.read(info))
        executable = plist['CFBundleExecutable']
        if not isinstance(executable, str) or pathlib.PurePosixPath(executable).name != executable or executable in ('', '.', '..'):
            raise ValueError('invalid app executable name')
        binary_path = info.filename[:-len('Info.plist')] + executable
        binary = archive.getinfo(binary_path)
        if not binary.file_size or binary.is_dir() or stat.S_ISLNK(binary.external_attr >> 16):
            raise ValueError('invalid app executable')
        result = dict(bundle=plist['CFBundleIdentifier'], name=plist.get('CFBundleDisplayName') or plist['CFBundleName'],
                      version=plist['CFBundleShortVersionString'], build=plist['CFBundleVersion'], executable=executable)
        if any(not isinstance(value, str) or not 0 < len(value) <= 255 or not value.isprintable() for value in result.values()):
            raise ValueError('invalid app metadata')
        url_types = plist.get('CFBundleURLTypes')
        if isinstance(url_types, list):
            schemes = {
                scheme.lower()
                for kind in url_types if isinstance(kind, dict) and isinstance(kind.get('CFBundleURLSchemes'), list)
                for scheme in kind['CFBundleURLSchemes']
                if isinstance(scheme, str) and re.fullmatch(r'[a-zA-Z][a-zA-Z0-9+.-]{0,63}', scheme)
            }
            if 0 < len(schemes) <= 128:
                result['urlSchemes'] = sorted(schemes)
        if has_unattended_marker(archive, info.filename[:-len('Info.plist')], binary):
            result['unattendedMarker'] = UNATTENDED.decode('ascii')
        return result


if __name__ == '__main__':
    if sys.argv[1:2] in (['--help'], ['-h']):
        print('Usage: dora-ios-ipa.py SOURCE DESTINATION PIN  (internal helper for res device dora-ios)')
        sys.exit(0)
    os.umask(0o077)
    try:
        print(json.dumps(stage(*sys.argv[1:])))
    except Exception:
        # Do not print IPA contents or caller paths on rejection.
        sys.exit(1)
