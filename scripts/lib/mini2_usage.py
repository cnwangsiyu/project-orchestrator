"""Bounded Darwin execution telemetry. Raw process arguments never leave memory."""
import ctypes
import json
import math
import re
import struct
import sys
import time

TREE_SAMPLE_SECONDS = 5
TREE_ALERT_SECONDS = 30
TREE_PREFIX = "[mini2-tree] "
_JOB_FLAGS = ("-j", "-jobs", "--jobs", "--parallel", "-P", "-num-threads", "-threads", "--threads",
              "--maxWorkers", "--max-workers", "-parallel-testing-worker-count",
              "-maximum-parallel-testing-workers", "-maximum-concurrent-test-simulator-destinations",
              "-thinlto-jobs", "--thinlto-jobs", "-Wl,-thinlto-jobs", "-Wl,--thinlto-jobs",
              "-Dorg.gradle.workers.max")
_JOB_EXACT = frozenset(_JOB_FLAGS)
_JOB_ATTACHED = re.compile(r"(-j|-P)([0-9]{1,6})\Z")
_JOB_VALUE = re.compile(r"[0-9]{1,6}%?\Z")
_COMMAND_NAME = re.compile(r"[A-Za-z0-9_.+@-]{1,48}\Z")


def process_argv(pid):
    # Darwin KERN_PROCARGS2: argc, executable, NUL padding, argc argv entries,
    # then environment. Never split or inspect the environment.
    libc = ctypes.CDLL(None, use_errno=True)
    mib = (ctypes.c_int * 3)(1, 49, pid)
    buf = ctypes.create_string_buffer(256 * 1024)
    size = ctypes.c_size_t(len(buf))
    if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) or size.value < 5:
        return []
    raw = buf.raw[:size.value]
    argc = struct.unpack_from("=i", raw)[0]
    end = raw.find(b"\0", 4)
    if end < 0 or not 0 < argc <= 8192:
        return []
    start = end + 1
    while start < len(raw) and not raw[start]:
        start += 1
    args = []
    for _ in range(argc):
        end = raw.find(b"\0", start)
        if end < 0:
            return []
        args.append(raw[start:end].decode(errors="replace"))
        start = end + 1
    return args


def job_flags(argv):
    flags = []
    for index, arg in enumerate(argv[1:], 1):
        name, sep, value = arg.partition("=")
        if name in _JOB_EXACT:
            value = value if sep else argv[index + 1] if index + 1 < len(argv) else ""
        elif match := _JOB_ATTACHED.fullmatch(arg):
            name, value = match.groups()
        elif arg == "-parallelizeTargets":
            if arg not in flags:
                flags.append(arg)
            continue
        else:
            continue
        if _JOB_VALUE.fullmatch(value):
            flag = name + "=" + value
            if flag not in flags:
                flags.append(flag)
    return flags[:12]


def parse_tree_ps(listing):
    rows = {}
    for line in listing.splitlines():
        fields = line.split(maxsplit=5)
        if len(fields) != 6 or fields[4].startswith("Z"):
            continue
        try:
            pid, pgid, rss = map(int, fields[:3])
            cpu = float(fields[3])
        except ValueError:
            continue
        if not math.isfinite(cpu) or cpu < 0:
            continue
        name = fields[5].strip()
        rows[pid] = dict(pid=pid, pgid=pgid, rss=rss * 1024, cpu=cpu,
                         command=name if _COMMAND_NAME.fullmatch(name) else "unknown")
    return rows


class TreeUsage:
    def __init__(self, run_id, cores, *, emit=None, alert_suppressed=None):
        self.run_id = run_id
        self.cores = cores
        self.emit = emit if emit is not None else self.stream
        self.alert_suppressed = alert_suppressed
        self.warning = None
        self.last_sample = self.over_since = None
        self.samples = self.missed = 0
        self.total = dict(processCount=0, cpuPercent=0, load1=0, simulatorCount=0,
                          simulatorProcessCount=0, simulatorCpuPercent=0, rssBytes=0, simulatorRssBytes=0)
        self.peak = self.total.copy()
        self.top = {}

    @staticmethod
    def stream(row):
        try:
            print(TREE_PREFIX + json.dumps(row, separators=(",", ":")), file=sys.stderr, flush=True)
        except OSError:
            pass  # The terminal receipt still carries the evidence if SSH dropped.

    def unavailable(self):
        self.missed += 1
        self.over_since = None

    def sample(self, rows, load1, flags, *, now=None, at=None, unknown=0, simulators=(), simulator_pids=()):
        now = time.monotonic() if now is None else now
        at = time.time() if at is None else at
        simulator_rows = [r for r in rows if r["pid"] in simulator_pids]
        usage = dict(processCount=len(rows), cpuPercent=round(sum(r["cpu"] for r in rows), 1),
                     load1=round(load1, 2), simulatorCount=len(simulators), simulatorProcessCount=len(simulator_rows),
                     simulatorCpuPercent=round(sum(r["cpu"] for r in simulator_rows), 1),
                     rssBytes=sum(r["rss"] for r in rows), simulatorRssBytes=sum(r["rss"] for r in simulator_rows))
        offenders = [dict(command=r["command"], cpuPercent=r["cpu"], flags=flags(r),
                          scope="simulator" if r["pid"] in simulator_pids else "payload")
                     for r in sorted(rows, key=lambda r: (-r["cpu"], r["pid"]))[:5]]
        self.samples += 1
        for field, value in usage.items():
            self.total[field] += value
            self.peak[field] = max(self.peak[field], value)
        for offender in offenders:
            name = offender["scope"], offender["command"], tuple(offender["flags"])
            if offender["cpuPercent"] > self.top.get(name, {}).get("cpuPercent", -1):
                self.top[name] = offender
        self.top = dict(sorted(self.top.items(), key=lambda item: -item[1]["cpuPercent"])[:5])
        if self.alert_suppressed and self.alert_suppressed(at):
            self.over_since = None
        elif usage["cpuPercent"] > self.cores * 200:
            if self.over_since is None or now - self.last_sample > TREE_SAMPLE_SECONDS * 2:
                self.over_since = now
            if self.warning is None and now - self.over_since >= TREE_ALERT_SECONDS:
                self.warning = dict(at=at, cpuPercent=usage["cpuPercent"], seconds=round(now - self.over_since, 1))
        else:
            self.over_since = None
        self.last_sample = now
        if self.emit:
            self.emit(dict(runId=self.run_id, at=at, cores=self.cores, unknown=unknown,
                           warning=self.warning, **usage))

    def summary(self):
        return dict(cores=self.cores, samples=self.samples, missedSamples=self.missed,
                    peak=self.peak if self.samples else None,
                    avg={k: round(v / self.samples, 2) for k, v in self.total.items()} if self.samples else None,
                    topOffenders=list(self.top.values()), warning=self.warning)
