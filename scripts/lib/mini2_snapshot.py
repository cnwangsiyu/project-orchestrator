"""Tar transport for T358 format-1 snapshots. Also embedded in the mini2 runner."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import stat
import tarfile
import unicodedata


@contextmanager
def snapshot_directory(root, parts=()):
    """Open each directory relative to its already-open parent."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open(root, flags)
    try:
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def snapshot_refuse(name, reason):
    raise RuntimeError(f"mini2 snapshot refused: {json.dumps(str(name))} ({reason})")


def snapshot_path(name):
    parts = name.split("/")
    if (any(ord(c) < 32 or ord(c) == 127 or c == "\\" for c in name)
            or any(p in ("", ".", "..") or p.casefold() == ".git" for p in parts)
            or (len(name) > 1 and name[0].isalpha() and name[1] == ":")):
        snapshot_refuse(name, "unsafe path")
    return parts


def snapshot_link(workspace, name):
    """Check both lexical and actual resolution, including intermediate hops."""
    original = os.readlink(workspace/name)
    parent = snapshot_path(name)[:-1]

    def resolve(follow):
        parts = parent.copy()
        def components(target):
            if (target.startswith("/") or "\\" in target or any(ord(c) < 32 or ord(c) == 127 for c in target)
                    or (len(target) > 1 and target[0].isalpha() and target[1] == ":")):
                snapshot_refuse(name, "invalid or absolute symlink target")
            return target.split("/")[::-1]

        pending = components(original)
        hops = 0
        while pending:
            part = pending.pop()
            if part in ("", "."):
                continue
            if part == "..":
                if not parts:
                    snapshot_refuse(name, "symlink escapes tree")
                parts.pop()
                continue
            if part.casefold() == ".git":
                snapshot_refuse(name, "symlink enters Git metadata")
            parts.append(part)
            if follow:
                linked = workspace.joinpath(*parts)
                mode = linked.lstat().st_mode
                if stat.S_ISLNK(mode):
                    hops += 1
                    if hops > 32:
                        snapshot_refuse(name, "too many symlink hops")
                    parts.pop()
                    pending.extend(components(os.readlink(linked)))
                elif not stat.S_ISDIR(mode) and pending:
                    snapshot_refuse(name, "symlink traverses a non-directory")
        if not parts:
            snapshot_refuse(name, "symlink resolves to the tree root")
        return parts

    resolve(False)
    try:
        parts = resolve(True)
    except (FileNotFoundError, NotADirectoryError):
        snapshot_refuse(name, "missing symlink target")
    if workspace.joinpath(*parts).is_dir() and parent[:len(parts)] == parts:
        snapshot_refuse(name, "symlink points to an ancestor directory")


def snapshot_manifest(file, pin):
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            snapshot_refuse(file, "manifest must be a regular file")
        raw = stream.read()
    if hashlib.sha256(raw).hexdigest() != pin:
        snapshot_refuse(file, "manifest SHA-256 mismatch")
    return json.loads(raw)


class SnapshotFile:
    """Hash the exact bytes that enter or leave the tar."""
    def __init__(self, stream):
        self.stream = stream
        self.digest = hashlib.sha256()

    def read(self, size):
        block = self.stream.read(size)
        self.digest.update(block)
        return block


def pack_snapshot(workspace, manifest, pin, tar_path, index_path):
    entries = snapshot_manifest(manifest, pin)["entries"]
    index = {}
    children = {"": set(), **{name: set() for name, row in entries.items() if row["kind"] == "directory"}}
    for name in entries:
        parent, _, child = name.rpartition("/")
        children[parent].add(child)
    # Check directory contents before opening any file. Never enumerate through links.
    for parent, expected in children.items():
        with snapshot_directory(workspace, snapshot_path(parent) if parent else ()) as fd:
            names = set(os.listdir(fd))
        extra = names - expected
        missing = expected - names
        if extra or missing:
            snapshot_refuse(Path(parent)/min(extra or missing), "extra entry" if extra else "missing entry")

    with tarfile.open(tar_path, "x:", format=tarfile.PAX_FORMAT) as archive:
        for name, row in sorted(entries.items()):
            *parts, leaf = snapshot_path(name)
            with snapshot_directory(workspace, parts) as fd:
                info = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
                item = tarfile.TarInfo(name)
                if row["kind"] == "directory" and stat.S_ISDIR(info.st_mode) and stat.S_IMODE(info.st_mode) == row["mode"]:
                    item.type, item.mode = tarfile.DIRTYPE, row["mode"]
                    archive.addfile(item)
                elif row["kind"] == "symlink" and stat.S_ISLNK(info.st_mode):
                    item.type, item.mode = tarfile.SYMTYPE, 0o777
                    item.linkname = os.readlink(leaf, dir_fd=fd)
                    if item.linkname != row["target"]:
                        snapshot_refuse(name, "symlink target mismatch")
                    snapshot_link(workspace, name)
                    archive.addfile(item)
                elif row["kind"] == "file" and stat.S_ISREG(info.st_mode):
                    item.mode, item.size = row["mode"], row["bytes"]
                    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                    with os.fdopen(os.open(leaf, flags, dir_fd=fd), "rb") as stream:
                        opened = os.fstat(stream.fileno())
                        if (not stat.S_ISREG(opened.st_mode) or stat.S_IMODE(opened.st_mode) != item.mode
                                or opened.st_size != item.size):
                            snapshot_refuse(name, "file size or mode mismatch")
                        checked = SnapshotFile(stream)
                        archive.addfile(item, checked)
                        if checked.digest.hexdigest() != row["sha256"] or stream.read(1):
                            snapshot_refuse(name, "file SHA-256 or size mismatch")
                    index[name] = archive.offset - ((item.size + 511) // 512) * 512
                else:
                    snapshot_refuse(name, "type or mode mismatch")
    Path(index_path).write_text(json.dumps(index))


def unpack_snapshot(run, evidence):
    """Only manifest entries may be written, with exclusive no-follow opens."""
    manifest = run/"snapshot.json"
    doc = snapshot_manifest(manifest, evidence["manifestSha256"])
    entries = doc["entries"]
    if (doc["format"] != 1 or doc["status"] != "candidate" or doc["gaps"] != []
            or len(entries) != evidence["entryCount"]
            or sum(row["bytes"] for row in entries.values()) != evidence["bytes"]):
        snapshot_refuse(manifest, "manifest is not the admitted snapshot")

    aliases = set()
    for name, row in entries.items():
        snapshot_path(name)
        alias = unicodedata.normalize("NFD", name).casefold()
        if alias in aliases:
            snapshot_refuse(name, "case or Unicode path collision")
        aliases.add(alias)
        parent, _, _ = name.rpartition("/")
        if parent and entries.get(parent, {}).get("kind") != "directory":
            snapshot_refuse(name, "parent is not a manifest directory")
        if row["kind"] != "symlink" and (type(row["mode"]) is not int or row["mode"] & ~0o777):
            snapshot_refuse(name, "unsafe mode")

    workspace = run/"work"
    workspace.mkdir(mode=0o700)
    with os.fdopen(os.open(run/"snapshot.tar", os.O_RDONLY | os.O_NOFOLLOW), "rb") as tar:
        if os.fstat(tar.fileno()).st_size != evidence["tarBytes"]:
            snapshot_refuse("snapshot.tar", "tar size mismatch")
        digest = hashlib.sha256()
        while block := tar.read(1024*1024):
            digest.update(block)
        if digest.hexdigest() != evidence["tarSha256"]:
            snapshot_refuse("snapshot.tar", "tar SHA-256 mismatch")
        tar.seek(0)
        with tarfile.open(fileobj=tar, mode="r:") as archive:
            for name, row in sorted(entries.items()):
                item = archive.next()
                if item is None or item.name != name or item.size != row["bytes"]:
                    snapshot_refuse(name, "tar entry name or size mismatch")
                *parts, leaf = snapshot_path(name)
                with snapshot_directory(workspace, parts) as fd:
                    if row["kind"] == "directory" and item.isdir() and item.mode == row["mode"]:
                        os.mkdir(leaf, 0o700, dir_fd=fd)
                    elif row["kind"] == "file" and item.type == tarfile.REGTYPE and item.mode == row["mode"] and not item.sparse:
                        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                        with archive.extractfile(item) as source, os.fdopen(os.open(leaf, flags, 0o600, dir_fd=fd), "wb") as dest:
                            checked = SnapshotFile(source)
                            remaining = item.size
                            while remaining:
                                block = checked.read(min(remaining, 1024*1024))
                                if not block:
                                    snapshot_refuse(name, "truncated tar entry")
                                dest.write(block)
                                remaining -= len(block)
                            if checked.digest.hexdigest() != row["sha256"]:
                                snapshot_refuse(name, "file SHA-256 mismatch")
                            os.fchmod(dest.fileno(), row["mode"])
                    elif row["kind"] == "symlink" and item.issym() and item.linkname == row["target"]:
                        if hashlib.sha256(os.fsencode(item.linkname)).hexdigest() != row["sha256"]:
                            snapshot_refuse(name, "symlink SHA-256 mismatch")
                        os.symlink(item.linkname, leaf, dir_fd=fd)
                    else:
                        snapshot_refuse(name, "tar entry type, mode or target mismatch")
            if extra := archive.next():
                snapshot_refuse(extra.name, "extra tar entry")

    for name, row in entries.items():
        if row["kind"] == "symlink":
            snapshot_link(workspace, name)
    for name, row in sorted(entries.items(), reverse=True):
        if row["kind"] == "directory":
            with snapshot_directory(workspace, snapshot_path(name)) as fd:
                os.fchmod(fd, row["mode"])
    return workspace
