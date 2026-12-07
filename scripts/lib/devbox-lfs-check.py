"""Report pointer paths only; never hydrate files or change the source store."""
import json
import os
import re
import stat
import subprocess
import sys

repo, commit, mode = sys.argv[1:]
request = json.load(sys.stdin)
paths = request["files"]
ignored = set(request.get("ignored", []))
limit = 1024  # Git LFS pointer files are smaller than this bound.
result = {"count": 0, "paths": [], "ignored": {"count": 0, "paths": []}}


def pointer(data):
    lines = data.splitlines()
    return (len(lines) >= 3 and lines[0] in (b"version https://git-lfs.github.com/spec/v1", b"version https://hawser.github.com/spec/v1")
            and any(re.fullmatch(rb"oid sha256:[0-9a-f]{64}", line) for line in lines[1:])
            and any(re.fullmatch(rb"size [0-9]+", line) for line in lines[1:]))


def record(bucket, path):
    bucket["count"] += 1
    if len(bucket["paths"]) < 20:
        bucket["paths"].append(path)


def worktree_bytes(root, path):
    parts = path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise RuntimeError("Git LFS check refuses path outside repository: " + path)
    parent = os.dup(root)
    try:
        for part in parts[:-1]:
            next_parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            os.close(parent)
            parent = next_parent
        info = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            return b""
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            os.close(fd)
            return b""
        with os.fdopen(fd, "rb") as source:
            return source.read(limit + 1)
    except FileNotFoundError:  # Deleted tracked files do not ship.
        return b""
    except OSError as error:
        raise RuntimeError("Git LFS check refuses symlink or invalid parent path: " + path) from error
    finally:
        os.close(parent)


def check_blobs(bucket, selected=None):
    tree = subprocess.check_output(["git", "-C", repo, "ls-tree", "-rlz", commit])
    small = []
    for row in tree.split(b"\0"):
        if not row:
            continue
        meta, path = row.split(b"\t", 1)
        file_mode, kind, oid, size = meta.split()
        name = os.fsdecode(path)
        if kind == b"blob" and file_mode in (b"100644", b"100755") and int(size) <= limit and (selected is None or name in selected):
            small.append((oid, name))
    # One bounded request/response at a time avoids pipe deadlocks on large trees.
    with subprocess.Popen(["git", "-C", repo, "cat-file", "--batch"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as batch:
        for oid, path in small:
            batch.stdin.write(oid + b"\n")
            batch.stdin.flush()
            header = batch.stdout.readline().split()
            if len(header) != 3 or header[1] != b"blob" or not 0 <= int(header[2]) <= limit:
                raise RuntimeError("invalid Git LFS blob response")
            data = batch.stdout.read(int(header[2]))
            if batch.stdout.read(1) != b"\n":
                raise RuntimeError("incomplete Git LFS blob response")
            if pointer(data):
                record(bucket, path)
        batch.stdin.close()
        if batch.wait():
            raise RuntimeError("Git LFS blob check failed")

if mode == "worktree":
    root = os.open(repo, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for path in sorted(set(paths) - ignored):
            data = worktree_bytes(root, path)
            if len(data) <= limit and pointer(data):
                record(result, path)
    finally:
        os.close(root)
    if ignored:
        check_blobs(result["ignored"], ignored)
else:
    check_blobs(result)

print(json.dumps(result))
