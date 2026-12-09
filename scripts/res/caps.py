"""Dated capacity overrides. Diagnostics are read-only and never gate admission."""
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


CONFIG = "machine.conf"
REGISTRY = "resources.tsv"
LEDGER = "cap-records.json"
PENDING = "cap-pending.json"
OWNER_PROJECT = "orchestrator"
IDENT = r"[A-Za-z0-9_.-]+"
SETTING = r"[A-Z][A-Z0-9_]*(?:\.[A-Za-z0-9_.-]+)?"
ANNOTATION = re.compile(r"#\s*review-by=(\d{4}-\d\d-\d\d)\s+reason=(.+)")
HOST_CAP = re.compile(r"DEVBOX_MAX_CLAIMS\.[A-Za-z0-9][A-Za-z0-9.-]*")
POLICIES = {"open", "ask-user", "never"}
MAIN_KEYS = {"BUILD_MAX_CONCURRENCY", "LOAD_LIMIT", "LOAD_LIMIT_WITH_LANES", "MIN_AVAIL_GIB",
             "LOCAL_LOAD_LIMIT", "LOCAL_MIN_AVAILABLE_GIB", "LOCAL_MIN_FREE_GIB"}
USAGE = "res cap set <target> <key>=<value> --until <YYYY-MM-DD|+Nd> --lift-when '<condition>' [--note '<text>']"


def today():
    return dt.datetime.now(dt.timezone.utc).date()


def expiry(raw):
    now = today()
    if re.fullmatch(r"\+[1-9][0-9]{0,5}d", raw):
        day = now + dt.timedelta(days=int(raw[1:-1]))
    elif re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):
        day = dt.date.fromisoformat(raw)
    else:
        raise ValueError("--until needs a UTC date or +Nd")
    if day < now or day == dt.date.max:
        raise ValueError("--until needs a valid UTC date today or later")
    return day.isoformat()


def text(file, maximum=1048576):
    try:
        with os.fdopen(os.open(file, os.O_RDONLY | os.O_NONBLOCK), "rb") as stream:
            meta = os.fstat(stream.fileno())
            if not stat.S_ISREG(meta.st_mode) or meta.st_size > maximum:
                raise ValueError(f"{file.name} is not a bounded regular file")
            data = stream.read(maximum + 1)
            if len(data) > maximum:
                raise ValueError(f"{file.name} exceeds its size limit")
            return data.decode("utf-8")
    except FileNotFoundError:
        return ""


def atomic(file, value):
    mode = stat.S_IMODE(file.stat().st_mode) if file.exists() else 0o600
    fd, name = tempfile.mkstemp(prefix="." + file.name + ".", dir=file.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, file)
    finally:
        Path(name).unlink(missing_ok=True)


def state(root, file):
    return json.loads(text(root / file, 4 * 1048576) or "{}")


def registry_line(line):
    fields = line.rstrip("\r\n").split("\t", 4)
    if len(fields) == 5 and re.fullmatch(IDENT, fields[0]) and fields[2] in POLICIES:
        return fields


def compute_row(fields):
    return fields[3] == "-" and fields[0].startswith(("devbox-", "heavy-", "mini2-")) and fields[1] in {"slot", "remote"}


def setting_line(line):
    name, sep, value = line.strip().partition("=")
    if sep and re.fullmatch(SETTING, name.strip()):
        return name.strip(), value.strip()


def read_values(file, content):
    values, annotated = {}, {}
    previous = ""
    for line in content.splitlines():
        fields = registry_line(line) if file == REGISTRY else setting_line(line)
        if fields and (file == CONFIG or compute_row(fields)):
            name, value = (fields[0], fields[2]) if file == REGISTRY else fields
            values[name] = value
            match = ANNOTATION.fullmatch(previous.strip())
            if match and match[2].strip():
                try:
                    annotated[name] = dt.date.fromisoformat(match[1]).isoformat(), match[2]
                except ValueError:
                    pass
        previous = line
    return values, annotated


def resolve(root, target, key):
    if target == CONFIG and (key in MAIN_KEYS or key == "DEVBOX_MAX_CLAIMS" or HOST_CAP.fullmatch(key)):
        return CONFIG, key
    if target == "main" and key in MAIN_KEYS:
        return CONFIG, key
    if target == "devbox" and key in {"MAX_CLAIMS", "DEVBOX_MAX_CLAIMS"}:
        return CONFIG, "DEVBOX_MAX_CLAIMS"
    rows = [row for line in text(root / REGISTRY).splitlines() if (row := registry_line(line)) and compute_row(row)]
    if target == REGISTRY and key.endswith(".policy"):
        target, key = key[:-len(".policy")], "policy"
    row = next((row for row in rows if row[0] == target), None)
    if row and key == "policy":
        return REGISTRY, row[0]
    if key in {"MAX_CLAIMS", "DEVBOX_MAX_CLAIMS"}:
        hosts = [match[1].rstrip(".") for row_ in rows if row_[0].startswith("devbox-")
                 and (match := re.search(r"\b[\w.-]+@([A-Za-z0-9][A-Za-z0-9.-]*)", row_[4]))
                 and (row_ == row or match[1].rstrip(".") == target)]
        if hosts:
            return CONFIG, "DEVBOX_MAX_CLAIMS." + hosts[0]
    raise ValueError("target/key is not a supported compute cap; use main BUILD_MAX_CONCURRENCY, a devbox host MAX_CLAIMS, or a compute resource ID policy")


def patch(file, name, value, content):
    lines = content.splitlines(keepends=True)
    found = False
    for i, line in enumerate(lines):
        fields = registry_line(line) if file == REGISTRY else setting_line(line)
        if not fields or fields[0] != name:
            continue
        if found:
            raise ValueError(f"duplicate cap key: {file}:{name}")
        found = True
        ending = line[len(line.rstrip("\r\n")):]
        if i and ANNOTATION.fullmatch(lines[i-1].strip()):
            lines[i-1] = ""  # The ledger replaces the legacy review annotation.
        if file == REGISTRY:
            if not compute_row(fields) or value not in POLICIES:
                raise ValueError("compute policy must be open, ask-user or never")
            fields[2] = value
            lines[i] = "\t".join(fields) + ending
        elif value is None:
            lines[i] = ""
        else:
            lines[i] = re.sub(r"(=[ \t]*)[^\r\n]*?([ \t]*)$", lambda m: m[1] + value + m[2], line.rstrip("\r\n"), count=1) + ending
    if not found:
        if file == REGISTRY:
            raise ValueError("compute resource no longer exists: " + name)
        if value is not None:
            if content and not content.endswith("\n"):
                raise ValueError("machine.conf must end with a newline")
            lines.append(f"{name}={value}\n")
    patched = "".join(lines)
    return patched or ("\n" if file == CONFIG else "")


def board(root, record):
    deadline = (dt.date.fromisoformat(record["until"]) + dt.timedelta(days=1)).isoformat() + "T00:00:00Z"
    script = Path(__file__).resolve().parents[1] / "board.mjs"
    location = record["file"] + ":" + record["key"]
    lift = f"res cap lift {record['target']} {record['inputKey']}"
    active = record["active"]
    args = ["node", str(script), "set", record["task"], "--project", OWNER_PROJECT,
            "--title", "Review temporary cap: " + location, "--state", "blocked" if active else "done",
            "--deadline", deadline if active else "", "--blocker", "resource:temporary cap review due " + deadline if active else "",
            "--next", f"Rules owner: {lift} when {record['liftWhen']}; otherwise renew with a new review date." if active else "Cap lifted; baseline restored.",
            "--note", f"review-by={record['until']} {record['note']}".strip()]
    # RES_DIR overrides are isolated from the rules owner's live board.
    orch = root.parent if root.name == "_shared" else root
    result = subprocess.run(args, env={**os.environ, "ORCH_ROOT": str(orch), "RULES_SHARED": str(root)},
                            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if result.returncode:
        raise ValueError("could not update the rules-owner board; no config change published by this attempt")


def validate(file, candidate):
    if file == CONFIG:
        if len(candidate.encode("utf-8")) > 65536:
            raise ValueError("machine.conf exceeds 64 KiB")
        scope = {}
        exec(os.environ["RES_MACHINE_SOURCE"], scope)
        scope["parse_config"](candidate)


def complete(root, records, pending):
    record = pending["record"]
    file = root / record["file"]
    original = text(file)
    observed = read_values(file.name, original)[0].get(record["key"])
    if observed not in (pending["previous"], record["expected"]):
        raise ValueError(f"{record['file']}:{record['key']} changed during a pending cap operation; restore the recorded value and retry res cap set or res cap lift")
    changed = patch(file.name, record["key"], record["expected"], original)
    validate(file.name, changed)
    board(root, record)
    if text(file) != original:
        raise ValueError(f"{file.name} changed during publication; retry res cap set or res cap lift")
    if original != changed:
        atomic(file, changed)
    records[record["file"] + ":" + record["key"]] = record
    atomic(root / LEDGER, json.dumps(records, indent=2, sort_keys=True) + "\n")
    (root / PENDING).unlink()


def diagnostics(root):
    records = state(root, LEDGER)
    pending = state(root, PENDING)
    if pending:
        record = pending["record"]
        yield f"CAP-UPDATE-PENDING {record['file']}:{record['key']}; retry res cap set or res cap lift"
    for file in (CONFIG, REGISTRY):
        values, annotated = read_values(file, text(root / file))
        managed = {r["key"]: r for r in records.values() if r["file"] == file}
        keys = set(managed) | set(annotated)
        if file == CONFIG:
            keys.update(name for name in values if HOST_CAP.fullmatch(name))
        for name in sorted(keys):
            record = managed.get(name)
            if record is None or values.get(name) != record["expected"]:
                yield f"UNTRACKED-LIMIT {file}:{name}"
            if record and record["active"] and record["until"] < today().isoformat():
                yield f"OVERDUE-LIMIT {file}:{name} review-by={record['until']} task={record['task']}"
            elif not record and name in annotated and annotated[name][0] < today().isoformat():
                review, reason = annotated[name]
                yield f"OVERDUE-LIMIT {file}:{name} review-by={review} reason={reason}"


def show_diagnostics(root):
    try:
        for line in diagnostics(root):
            print(line, flush=True)
    except (OSError, ValueError, TypeError, KeyError):
        print("res cap: limit diagnostics unavailable", file=sys.stderr, flush=True)


def main(root, argv):
    parser = argparse.ArgumentParser(prog="res cap", epilog=USAGE)
    ops = parser.add_subparsers(dest="op", required=True)
    ops.add_parser("status", help=argparse.SUPPRESS)
    ops.add_parser("list")
    setter = ops.add_parser("set", usage=USAGE)
    setter.add_argument("target")
    setter.add_argument("assignment")
    setter.add_argument("--until", required=True, type=expiry)
    setter.add_argument("--lift-when", required=True)
    setter.add_argument("--note", default="")
    lift = ops.add_parser("lift", usage="res cap lift <target> <key>")
    lift.add_argument("target")
    lift.add_argument("key")
    args = parser.parse_args(argv)
    if args.op == "status":
        show_diagnostics(root)
        return
    if args.op == "list":
        for location, record in sorted(state(root, LEDGER).items()):
            if record["active"]:
                print(f"{location}={record['expected']} review-by={record['until']} task={record['task']} lift-when={record['liftWhen']}")
        show_diagnostics(root)
        return
    if args.op == "set":
        args.key, _, value = args.assignment.partition("=")
        if (not re.fullmatch(r"[A-Za-z0-9.]+", value) and value not in POLICIES) or not args.lift_when.strip():
            raise ValueError(USAGE)
        if any(len(s) > 400 or any(ord(c) < 32 for c in s) for s in (args.lift_when, args.note)):
            raise ValueError("--lift-when and --note need one line each (up to 400 characters)")
    with (root / "cap.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        records = state(root, LEDGER)
        pending = state(root, PENDING)
        if pending:
            complete(root, records, pending)
        file, name = resolve(root, args.target, args.key)
        location = file + ":" + name
        previous = records.get(location)
        current, annotated = read_values(file, text(root / file))
        observed = current.get(name)
        if args.op == "lift":
            if not previous:
                raise ValueError(f"no recorded cap for {location}; res cap list shows unmanaged limits")
            if not previous["active"]:
                print(f"{location} already lifted")
                return
            record = {**previous, "expected": previous["baseline"], "active": False}
        else:
            if file == CONFIG and not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value):
                raise ValueError("machine.conf caps require a numeric value")
            if file == REGISTRY and value not in POLICIES:
                raise ValueError("compute policy must be open, ask-user or never")
            if not previous and name in annotated and not HOST_CAP.fullmatch(name):
                raise ValueError(f"{location} has a legacy temporary annotation; restore the known baseline before running {USAGE}")
            baseline = previous["baseline"] if previous and previous["active"] else observed
            if not previous and HOST_CAP.fullmatch(name):
                baseline = None  # This override has no permanent per-host value.
            record = dict(file=file, key=name, target=args.target, inputKey=args.key, baseline=baseline, expected=value,
                          active=True, until=args.until, liftWhen=args.lift_when, note=args.note,
                          task="res-cap-" + hashlib.sha256(location.encode()).hexdigest()[:16])
        # Validate before enqueuing, so an invalid request cannot poison future mutations.
        candidate = patch(file, name, record["expected"], text(root / file))
        validate(file, candidate)
        pending = dict(record=record, previous=observed)
        atomic(root / PENDING, json.dumps(pending) + "\n")
        complete(root, records, pending)
    print(f"{args.op} {location} task={record['task']}")


if __name__ == "__main__":
    try:
        main(Path(sys.argv[1]).resolve(), sys.argv[2:])
    except (OSError, ValueError, OverflowError) as error:
        sys.exit(f"res cap: {error}")
