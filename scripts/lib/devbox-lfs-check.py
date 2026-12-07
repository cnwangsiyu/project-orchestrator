"""Report pointer paths only; never hydrate files or change the source store."""
import json
import os
import re
import stat
import subprocess
import sys

repo, commit, mode = sys.argv[1:]
paths = json.load(sys.stdin)
limit = 1024  # Git LFS pointer files are smaller than this bound.
found = []
count = 0


def pointer(data):
    lines = data.splitlines()
    return (len(lines) >= 3 and lines[0] == b"version https://git-lfs.github.com/spec/v1"
            and any(re.fullmatch(rb"oid sha256:[0-9a-f]{64}", line) for line in lines[1:])
            and any(re.fullmatch(rb"size [0-9]+", line) for line in lines[1:]))


def record(path):
    global count
    count += 1
    if len(found) < 20:
        found.append(path)


if mode == "worktree":
    for path in sorted(paths):
        target = os.path.join(repo, path)
        try:
            info = os.lstat(target)
        except FileNotFoundError:  # Deleted tracked files do not ship.
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            continue
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as source:
            data = source.read(limit + 1)
        if len(data) <= limit and pointer(data):
            record(path)
else:
    tree = subprocess.check_output(["git", "-C", repo, "ls-tree", "-rlz", commit])
    small = []
    for row in tree.split(b"\0"):
        if not row:
            continue
        meta, path = row.split(b"\t", 1)
        file_mode, kind, oid, size = meta.split()
        if kind == b"blob" and file_mode in (b"100644", b"100755") and int(size) <= limit:
            small.append((oid, os.fsdecode(path)))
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
                record(path)
        batch.stdin.close()
        if batch.wait():
            raise RuntimeError("Git LFS blob check failed")

print(json.dumps({"count": count, "paths": found}))
