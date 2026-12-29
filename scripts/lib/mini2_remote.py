"""Darwin-only, unsigned native runner. All mutable data belongs to one UUID.

No daemon workloads are qualified. Owned descendants and any unknown process
touching the workspace prevent cleanup and slot return; user activity is counted.
"""
import calendar
import ctypes
import errno
from contextlib import contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import shlex
import stat
import socket
import subprocess
import sys
import time
import uuid

# The remote command embeds the helper; direct module tests load its sibling.
if "decaying_load1" not in globals():
    import importlib.util
    _capacity_spec = importlib.util.spec_from_file_location("dynamic_capacity", Path(__file__).parents[1]/"res/dynamic_capacity.py")
    _capacity_module = importlib.util.module_from_spec(_capacity_spec)
    _capacity_spec.loader.exec_module(_capacity_module)
    decaying_load1 = _capacity_module.decaying_load1

if "remove_owned_tree" not in globals():
    import importlib.util
    _tree_spec = importlib.util.spec_from_file_location("owned_rmtree", Path(__file__).with_name("owned_rmtree.py"))
    _tree_module = importlib.util.module_from_spec(_tree_spec)
    _tree_spec.loader.exec_module(_tree_module)
    remove_owned_tree = _tree_module.remove_owned_tree

if "unpack_snapshot" not in globals():
    import importlib.util
    _snapshot_spec = importlib.util.spec_from_file_location("mini2_snapshot", Path(__file__).with_name("mini2_snapshot.py"))
    _snapshot_module = importlib.util.module_from_spec(_snapshot_spec)
    _snapshot_spec.loader.exec_module(_snapshot_module)
    unpack_snapshot = _snapshot_module.unpack_snapshot

if "TreeUsage" not in globals():
    _usage_spec = importlib.util.spec_from_file_location("mini2_usage", Path(__file__).with_name("mini2_usage.py"))
    _usage_module = importlib.util.module_from_spec(_usage_spec)
    _usage_spec.loader.exec_module(_usage_module)
    TreeUsage = _usage_module.TreeUsage
    TREE_SAMPLE_SECONDS = _usage_module.TREE_SAMPLE_SECONDS
    parse_tree_ps = _usage_module.parse_tree_ps
    process_argv = _usage_module.process_argv
    job_flags = _usage_module.job_flags

if "sim_alert_suppressed" not in globals():
    _boot_spec = importlib.util.spec_from_file_location("sim_boot_cost", Path(__file__).parents[1]/"res/sim_boot_cost.py")
    _boot_module = importlib.util.module_from_spec(_boot_spec)
    _boot_spec.loader.exec_module(_boot_module)
    sim_alert_suppressed = _boot_module.sim_alert_suppressed
    sim_begin = _boot_module.sim_begin
    sim_quiet = _boot_module.sim_quiet


def managed_simulators(project):
    if "SIM_DEVICE_SOURCE" in globals():
        namespace={"__name__":"kit_sim_metadata","SIM_BOOT_POLICY":SIM_BOOT_POLICY}
        exec(SIM_DEVICE_SOURCE,namespace)
        return namespace["list_devices"](project)
    spec=importlib.util.spec_from_file_location("sim_devices",Path(__file__).parents[1]/"res/sim_devices.py")
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module.list_devices(project)

OFFLINE_PROFILE = """(version 1)
(allow default)
(deny network*)
(allow network* (local unix-socket) (remote unix-socket))
(deny network* (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))
(deny mach-lookup (global-name "com.apple.dnssd.service") (global-name "com.apple.nsurlsessiond"))
"""
OFFLINE_SANDBOX = ["/usr/bin/sandbox-exec", "-p", OFFLINE_PROFILE]


def verify_offline():
    # Use a live TCP listener so a connection failure can only pass on an explicit
    # permission error. No traffic leaves this host, even without the sandbox.
    probe = '''
import errno, socket, sys
with socket.socket() as sock:
    sock.settimeout(2)
    try:
        sock.connect(("127.0.0.1", int(sys.argv[1])))
    except OSError as exc:
        if exc.errno in (errno.EPERM, errno.EACCES):
            pass
        else:
            raise
    else:
        sys.exit("TCP connection succeeded")
try:
    socket.getaddrinfo("example.com.", 443)
except socket.gaierror:
    pass
else:
    sys.exit("DNS resolution succeeded")
'''
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        with socket.create_connection(listener.getsockname(), timeout=2):
            pass
        result = subprocess.run(
            [*OFFLINE_SANDBOX, "/usr/bin/python3", "-B", "-c", probe, str(listener.getsockname()[1])],
            capture_output=True, timeout=10)
    if result.returncode:
        detail = result.stderr.decode(errors="replace").strip().splitlines()
        raise RuntimeError("mini2 TCP or DNS denial probe failed" + (": " + detail[-1] if detail else ""))

GIB = 1024 ** 3
ROOT = Path.home() / "mac-build-runner"
SIMULATOR_SET = "simulators.noindex"
SCRATCH = ("work", "cache", "home", "tmp", "DerivedData", "ModuleCache", "bin", SIMULATOR_SET)


def command(args, **kwargs):
    return subprocess.run(args, check=True, capture_output=True, text=True,
                          timeout=kwargs.pop("timeout", 10), **kwargs).stdout.strip()


def atomic(file, value):
    tmp = file.with_name(file.name + "." + str(uuid.uuid4()) + ".tmp")
    with tmp.open("x") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(tmp, file)


def metrics():
    if sys.platform != "darwin":
        raise RuntimeError("Darwin required")
    total = int(command(["/usr/sbin/sysctl", "-n", "hw.memsize"]))
    vm = command(["/usr/bin/vm_stat"])
    page = int(re.search(r"page size of (\d+) bytes", vm)[1])
    pages = {k: int(v) for k, v in re.findall(r"^([^:\n]+):\s+(\d+)\.", vm, re.M)}
    level = subprocess.run(["/usr/sbin/sysctl", "-n", "kern.memorystatus_level"],
                           capture_output=True, text=True, timeout=5)
    if level.returncode == 0:
        percent = float(level.stdout)
        if not math.isfinite(percent) or not 0 <= percent <= 100:
            raise RuntimeError("invalid memorystatus level")
        available = total * percent / 100
    elif "unknown oid" in level.stderr.lower():
        available = page * sum(pages[k] for k in ("Pages free", "Pages inactive", "Pages speculative"))
    else:
        raise RuntimeError("memory evidence unavailable")
    pressure = int(command(["/usr/sbin/sysctl", "-n", "kern.memorystatus_vm_pressure_level"]))
    swap = command(["/usr/sbin/sysctl", "-n", "vm.swapusage"])
    used, unit = re.search(r"used = ([\d.]+)([MG])", swap).groups()
    location = ROOT if ROOT.exists() else Path.home()
    if location.is_symlink(): raise RuntimeError("runner root must not be a symlink")
    disk = os.statvfs(location)
    # Also require df to identify a readable filesystem at the actual runner root.
    command(["/bin/df", "-k", str(location)])
    now=time.time()
    return dict(at=now, host=command(["/bin/hostname"]), os=command(["/usr/bin/sw_vers", "-productVersion"]),
                arch=command(["/usr/bin/uname", "-m"]), cores=int(command(["/usr/sbin/sysctl", "-n", "hw.ncpu"])),
                load1=os.getloadavg()[0], load1WindowSeconds=60, load5=os.getloadavg()[1], availableGiB=available/GIB, totalGiB=total/GIB,
                freeGiB=disk.f_bavail*disk.f_frsize/GIB, pressure=pressure,
                compressorGiB=pages["Pages occupied by compressor"]*page/GIB,
                compressedLogicalGiB=pages["Pages stored in compressor"]*page/GIB,
                swapGiB=float(used)/(1024 if unit == "M" else 1))


def facts():
    tools = {tool: command([tool, "--version"]).splitlines()[0] for tool in ("cmake", "ninja", "ccache")}
    tools["clang"] = command(["/usr/bin/clang", "--version"]).splitlines()[0]
    tools["xcode"] = command(["/usr/bin/xcodebuild", "-version"])
    tools["simulatorSDK"] = command(["/usr/bin/xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"])
    try:
        tools["deviceSDK"] = command(["/usr/bin/xcrun", "--sdk", "iphoneos", "--show-sdk-version"])
    except subprocess.SubprocessError:
        tools["deviceSDK"] = None
    if tools["cmake"] != "cmake version 4.4.5" or tools["ninja"] != "1.13.2" or tools["ccache"] != "ccache version 4.14.3":
        raise RuntimeError("native tool version changed")
    if "clang-2100.3.34.2" not in tools["clang"] or tools["xcode"] != "Xcode 27.1\nBuild version 27A9275":
        raise RuntimeError("compiler version changed")
    if tools["simulatorSDK"] != "27.1": raise RuntimeError("simulator SDK version changed")
    caps = ["cmake-native", "xcode-ios-sim-compile"]
    if tools["deviceSDK"] == "27.1":
        caps.append("xcode-ios-device-compile-unsigned")
    return dict(at=time.time(), host=command(["/bin/hostname"]), caps=caps, tools=tools)


class BSDInfo(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint32) for name in (
        "flags", "status", "xstatus", "pid", "ppid", "uid", "gid", "ruid", "rgid", "svuid", "svgid", "rfu")]
    _fields_ += [("comm", ctypes.c_char*16), ("name", ctypes.c_char*32)]
    _fields_ += [(name, ctypes.c_uint32) for name in ("nfiles", "pgid", "pjobc", "tdev", "tpgid", "nice")]
    _fields_ += [("start_sec", ctypes.c_uint64), ("start_usec", ctypes.c_uint64)]


class UniqueInfo(ctypes.Structure):
    _fields_ = [("uuid",ctypes.c_ubyte*16),("unique",ctypes.c_uint64),("parent_unique",ctypes.c_uint64),
                ("version",ctypes.c_int32),("original_parent_version",ctypes.c_int32),
                ("reserved2",ctypes.c_uint64),("reserved3",ctypes.c_uint64)]


class ProcessInfo(ctypes.Structure):
    _fields_ = [("bsd",BSDInfo),("unique",UniqueInfo)]


class IdentityUnreadable(RuntimeError):
    """The PID exists, but the kernel does not tell which process it is."""


def identity(pid, *, include_comm=False):
    lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    lib.proc_pidinfo.argtypes=[ctypes.c_int,ctypes.c_int,ctypes.c_uint64,ctypes.c_void_p,ctypes.c_int]
    combined = ProcessInfo()
    ctypes.set_errno(0)
    result = lib.proc_pidinfo(int(pid), 18, 0, ctypes.byref(combined), ctypes.sizeof(combined))
    error = ctypes.get_errno()
    buf = combined.bsd
    if result == 0:
        try: os.kill(int(pid), 0)
        except ProcessLookupError: return None
        except PermissionError: pass
        state = subprocess.run(["/bin/ps", "-p", str(pid), "-o", "stat="],
                               capture_output=True, text=True, timeout=3)
        if state.returncode == 0 and state.stdout.strip().startswith("Z"): return None
        # EPERM: the PID belongs to another user. ESRCH: the process is exiting.
        raise IdentityUnreadable(f"process identity unreadable: pid {int(pid)}, "
                                 f"{errno.errorcode.get(error, error)}, state {state.stdout.strip() or 'none'}")
    if result == ctypes.sizeof(combined) and buf.status == 5: return None  # Confirmed zombie.
    if result != ctypes.sizeof(combined) or buf.pid != int(pid) or buf.start_sec == 0 or not combined.unique.version:
        raise RuntimeError("invalid process identity")
    row = dict(pid=buf.pid, ppid=buf.ppid, pgid=buf.pgid, uid=buf.uid,
               start=[buf.start_sec, buf.start_usec], version=combined.unique.version,
               originalParentVersion=combined.unique.original_parent_version)
    if include_comm: row["comm"] = buf.comm.decode(errors="replace")
    return row


IDENTITY_UNKNOWN = (OSError, RuntimeError, subprocess.SubprocessError)


def stable_identity(pid, attempts=3):
    # A process caught mid-exec or mid-exit can be briefly unreadable; retry before treating it as evidence loss.
    for attempt in range(attempts):
        try: return identity(pid)
        except IDENTITY_UNKNOWN:
            if attempt == attempts - 1: raise
            time.sleep(0.02)


def process_birth_second(pid):
    result=subprocess.run(["/bin/ps","-p",str(pid),"-o","lstart="],
                          env={**os.environ,"LC_ALL":"C","TZ":"UTC"},capture_output=True,text=True,timeout=3)
    if result.returncode != 0: return None
    try: return calendar.timegm(time.strptime(result.stdout.strip(),"%a %b %d %H:%M:%S %Y"))
    except ValueError: return None


def recorded_process_present(row, attempts=10):
    for attempt in range(attempts):
        try: current=stable_identity(row["pid"])
        except IDENTITY_UNKNOWN:
            # A reused PID may belong to another user's process, which stays
            # unreadable for as long as it runs. A different birth second proves
            # the tracked generation is gone; unreadable/same-second results do
            # not. This is a read-only check, never used for signaling.
            try: born=process_birth_second(row["pid"])
            except (OSError, subprocess.SubprocessError): born=None
            if born and born != row["start"][0]: return False
            # The process may exit between two reads. Only a live one stays here.
            if attempt == attempts-1: raise
            time.sleep(0.2)
        else: return bool(current and current["start"] == row["start"])


def processes(tolerant=False, *, unknown=None):
    """Only resolved generations may be used for signaling. UNKNOWN is not absence."""
    listing = command(["/bin/ps", "-U", str(os.getuid()), "-o", "pid="])
    rows = {}
    for value in listing.split():
        pid = int(value)
        try: row = identity(pid) if tolerant else stable_identity(pid)
        except IDENTITY_UNKNOWN:
            if not tolerant: raise
            if unknown is not None: unknown.add(pid)
            continue
        if row: rows[pid] = row
    return rows


def tree_ps():
    return parse_tree_ps(command(["/bin/ps", "-U", str(os.getuid()), "-o", "pid=,pgid=,rss=,%cpu=,stat=,ucomm="]))


def task_family(current, ownership, spawn, leader):
    # The PGID/SID is created by this spawn, not inherited from the SSH session.
    # Do not seed from a recycled group leader on the far side of PID reuse.
    observed = current.get(spawn["pid"])
    if observed and leader and not same_process(leader, observed):
        return attributed(current, ownership)
    for row in current.values():
        if row["pgid"] == spawn["pgid"] and row["start"][0]*1_000_000 + row["start"][1] >= spawn["beforeUsec"]:
            try: sid = os.getsid(row["pid"])
            except OSError: continue
            if sid == spawn["sid"]:
                ownership[row["version"]] = True
    return attributed(current, ownership)


def sampled_flags(row, family):
    recorded = family.get(row["pid"])
    if not recorded:
        return []
    try:
        before = identity(row["pid"])
        if not before or not same_process(recorded, before): return []
        flags = job_flags(process_argv(row["pid"]))
        after = identity(row["pid"])
        return flags if after and same_process(before, after) else []
    except IDENTITY_UNKNOWN:
        return []


def attributed(current, ownership):
    """Attribute descendants by original parent generation, not process names.

    Unrelated and unknown processes are counted, never signaled. An unknown
    process touching the workspace is independently caught by lsof at cleanup.
    """
    pending={pid:row for pid,row in current.items() if row["version"] not in ownership}
    while pending:
        progressed=False
        for pid,row in list(pending.items()):
            if row["originalParentVersion"] in ownership:
                ownership[row["version"]]=ownership[row["originalParentVersion"]]
                pending.pop(pid); progressed=True
        if not progressed: break
    return {pid:row for pid,row in current.items() if ownership.get(row["version"]) is True}


def same_process(recorded, current):
    return all(recorded[field] == current[field] for field in ("pid", "start", "version"))


def describe_survivors(rows):
    described = []
    for row in rows:
        try: current = identity(row["pid"], include_comm=True)
        except (OSError, RuntimeError, subprocess.SubprocessError): current = None
        described.append({**row, "comm":current["comm"] if current and same_process(row,current) else None})
    return described


def settle(ownership, timeout=5, survivor_timeout=60, stop_owned=None, *, scan=None):
    """Wait for exiting owned children. Extend only when a survivor is observed."""
    started=time.monotonic()
    recorded={}
    empty=0
    while True:
        if scan is None:
            current=processes()
            remaining=attributed(current,ownership)
            unknown=set()
        else:
            current, remaining, unknown = scan()
        remaining.pop(os.getpid(),None)
        for pid,row in recorded.items():
            try: live=current.get(pid) or stable_identity(pid)
            except IDENTITY_UNKNOWN:
                if scan is None: raise
                unknown.add(pid)
                continue
            if live is None: continue
            if not same_process(row,live): return {**remaining, pid:row}, True
            remaining[pid]=live
        recorded.update(remaining)
        if stop_owned is not None: stop_owned(remaining.values())
        empty=empty+1 if not remaining and not unknown else 0
        left=started+(survivor_timeout if recorded else timeout)-time.monotonic()
        if empty >= 2 or left <= 0: return remaining, "unknown" if unknown else False
        time.sleep(min(0.2,left))


def signal_owned(row, sig):
    current = identity(row["pid"])
    if current is None: return
    if not same_process(row, current) or current["uid"] != row["uid"]:
        raise RuntimeError("process identity changed; retained")
    try: os.kill(row["pid"], sig)
    except ProcessLookupError: pass


def stop_recorded_children(rows, tracked, signals, stopped):
    for row in rows:
        version = row["version"]
        previous = signals.get(version)
        now = time.monotonic()
        if previous is not None and (previous[0] == signal.SIGKILL or now - previous[1] < 2):
            continue
        sig = signal.SIGTERM if previous is None else signal.SIGKILL
        tracked[row["pid"]] = row
        label = describe_survivors([row])[0]["comm"]
        signal_owned(row, sig)
        signals[version] = (sig, now)
        stopped.append(dict(pid=row["pid"], comm=label, signal=sig.name))


def location(run_id, *, create=True):
    if str(uuid.UUID(run_id)) != run_id: raise RuntimeError("invalid run UUID")
    run = ROOT / "runs" / run_id
    for folder in (ROOT, run.parent, run):
        try: info = folder.lstat()
        except FileNotFoundError:
            if not create or folder == run: continue
            folder.mkdir(mode=0o700, exist_ok=True)
            info = folder.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
            raise RuntimeError("unsafe runner directory: " + folder.name)
    return run


def launch_limits(data):
    limits=data.get("limits")
    if limits is None:
        if data.get("dynamic"): raise RuntimeError("dynamic lease launch limits missing")
        return dict(loadLimit=6,memoryFloorGiB=16,diskFloorGiB=20)
    if not isinstance(limits,dict) or set(limits)!={"loadLimit","memoryFloorGiB","diskFloorGiB"}:
        raise RuntimeError("invalid lease launch limits")
    if any(type(value) not in (int,float) or not math.isfinite(value) or value<=0 for value in limits.values()):
        raise RuntimeError("invalid lease launch limits")
    return limits


def launch_gate(sample,data):
    limits=launch_limits(data)
    load = sample["load5"]
    if data.get("loadBasis") == "load1-idle" and decaying_load1(sample,limits["loadLimit"]):
        load = sample["load1"] + data["cores"]
    elif data.get("loadBasis") == "load1-quiet-boot" and sim_quiet(sample):
        load = sample["load1"]
    if load>limits["loadLimit"] or sample["availableGiB"]<limits["memoryFloorGiB"] or sample["pressure"]!=1:
        raise RuntimeError("launch admission closed")


def disk_gate(estimate=0,floor=20):
    sample = metrics()
    if sample["freeGiB"]-estimate < floor: raise RuntimeError("disk gate closed")
    return sample


def prepare(data):
    run = location(data["runId"])
    disk_gate(data["diskGiB"],launch_limits(data)["diskFloorGiB"])
    run.mkdir(mode=0o700)  # Never replay or overwrite a launch UUID.
    atomic(run / "intent.json", data)
    print(json.dumps(dict(run=str(run))))


def receive(data):
    run = location(data["runId"],create=False)
    intent = run_file(run,"intent.json")
    with execution_guard(run,shared_execution(intent)):
        if os.path.lexists(run/"clean.json") or os.path.lexists(run/"launched"):
            raise RuntimeError("upload refused after launch or cleanup")
        receive_owned(run,intent,data)


def receive_owned(run,intent,data):
    if data["file"] not in owned_uploads(intent): raise RuntimeError("unknown upload")
    offline = intent.get("snapshot")
    expected_size = None
    if offline:
        expected_size = {"snapshot.json": offline["manifestBytes"], "snapshot.tar": offline["tarBytes"]}[data["file"]]
    disk_gate(data["diskGiB"],launch_limits(data)["diskFloorGiB"])
    file = run / data["file"]
    digest = hashlib.sha256()
    received = 0
    with file.open("xb") as out:
        while block := sys.stdin.buffer.read(1024*1024):
            received += len(block)
            if expected_size is not None and received > expected_size:
                raise RuntimeError("snapshot upload exceeds expected size")
            out.write(block)
            digest.update(block)
    if expected_size is not None and received != expected_size:
        raise RuntimeError("snapshot upload size mismatch")
    if digest.hexdigest() != intent["uploads"][data["file"]]: raise RuntimeError("upload digest mismatch")
    print("received")



REFUSED_BOOT = "simulator-boot-refused"


def isolation(run, offline=False, *, build_settings=None, isolated_simulators=False, refuse_simulators=False):
    """Keep writable compiler caches and outputs private; leave CPU jobs to the tools."""
    paths = {name:run/name for name in ("home","tmp","cache","DerivedData","ModuleCache","bin")}
    for folder in paths.values(): folder.mkdir(mode=0o700,exist_ok=True)
    if "SIM_DEVICE_SOURCE" in globals():
        (paths["bin"]/"kit-sim.py").write_text(SIM_DEVICE_SOURCE)
        (paths["bin"]/"simulator-costs.json").write_text(json.dumps(SIM_BOOT_POLICY))
    wrapper = paths["bin"]/"xcodebuild"
    # A lease without a boot shares the host. Refuse before CoreSimulator starts
    # a device: afterwards nothing ties that device to one of the shared runs.
    refuse = f'''
refuse_boot() {{
    : > {shlex.quote(str(run/REFUSED_BOOT))}
    printf 'mini2: refused %s: this run asked for no simulator boot (sim-boot none)\\n' "$1" >&2
    exit 64
}}
refuse_simulator_test() {{
    local arg testing=0 simulator=0
    for arg in "$@"; do
        case "$arg" in
            test|test-without-building) testing=1 ;;
            *platform=macOS*) return 0 ;;
            *platform=*Simulator*|iphonesimulator*|-sdk=iphonesimulator*|id=*|-destination=id=*|name=*|-destination=name=*) simulator=1 ;;
        esac
    done
    if ((testing && simulator)); then refuse_boot "xcodebuild test on a simulator"; fi
}}
''' if refuse_simulators else ""
    script = "#!/bin/bash" + refuse + '''
passthrough=0
list=0
scheme=0
testing=0
for arg in "$@"; do
    case "$arg" in
        -runFirstLaunch|-runFirstLaunch=*|-license|-license=*)
            printf 'mini2 xcodebuild: %s changes host-wide state and is disabled\\n' "$arg" >&2
            exit 64
            ;;
        -scheme|-scheme=*) scheme=1 ;;
        test|test-without-building) testing=1 ;;
        -list) list=1 ;;
        -version|-showsdks|-downloadPlatform|-downloadAllPlatforms|-importPlatform|-checkFirstLaunchStatus)
            passthrough=1 ;;
    esac
done
if [[ "$passthrough" == 1 || ( "$list" == 1 && "$scheme" == 0 ) ]]; then
    exec /usr/bin/xcodebuild "$@"
fi
if ((testing)) && [[ -n "${MINI2_SIM_DEVICE_SET:-}" ]]; then
    printf 'mini2 xcodebuild: isolated simulator runs must use simctl, not Xcode XCTest destinations\\n' >&2
    exit 64
fi
''' + ("refuse_simulator_test \"$@\"\n" if refuse_simulators else "") + '''if [[ "${MINI2_MAX_BOOTED_SIMULATORS:-0}" == 0 ]]; then testing=0; fi
args=()
while (($#)); do
    case "$1" in
        -parallel-testing-enabled|-parallel-testing-worker-count|-maximum-parallel-testing-workers|-maximum-concurrent-test-simulator-destinations)
            if ((testing)); then [[ $# -ge 2 ]] || exit 64; shift; else args+=("$1"); fi ;;
        -parallel-testing-enabled=*|-parallel-testing-worker-count=*|-maximum-parallel-testing-workers=*|-maximum-concurrent-test-simulator-destinations=*)
            if ((!testing)); then args+=("$1"); fi ;;
        *) args+=("$1") ;;
    esac
    shift
done
if ((testing)) && [[ "${MINI2_MAX_BOOTED_SIMULATORS:-0}" != 0 ]]; then
    args+=(-parallel-testing-enabled NO -maximum-concurrent-test-simulator-destinations "$MINI2_MAX_BOOTED_SIMULATORS")
fi
exec /usr/bin/xcodebuild "${args[@]}"'''
    if build_settings:
        script += " " + shlex.join(f"{name}={value}" for name, value in build_settings.items())
    script += ' -derivedDataPath "$MINI2_DERIVED_DATA" CLANG_MODULE_CACHE_PATH="$MINI2_MODULE_CACHE"'
    if offline:
        # Keep the enforced unsigned settings last in the real build invocation.
        script += (" CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="
                   " PROVISIONING_PROFILE= PROVISIONING_PROFILE_SPECIFIER=")
    wrapper.write_text(script + "\n")
    wrapper.chmod(0o700)
    if refuse_simulators:
        xcrun = paths["bin"]/"xcrun"
        xcrun.write_text("#!/bin/bash" + refuse + '''
if [[ "${1:-}" == simctl ]]; then
    action=2
    if [[ "${2:-}" == --set ]]; then action=4; elif [[ "${2:-}" == --set=* ]]; then action=3; fi
    case "${!action:-}" in
        boot) refuse_boot "simctl boot" ;;
        bootstatus) for arg in "$@"; do if [[ "$arg" == -b ]]; then refuse_boot "simctl bootstatus -b"; fi; done ;;
    esac
elif [[ "${1:-}" == xcodebuild ]]; then
    refuse_simulator_test "$@"
fi
exec /usr/bin/xcrun "$@"
''')
        xcrun.chmod(0o700)
    if isolated_simulators:
        xcrun = paths["bin"]/"xcrun"
        xcrun.write_text('''#!/bin/bash
if [[ "${1:-}" == simctl ]]; then
    shift
    for arg in "$@"; do
        case "$arg" in --set|--set=*) exit 64 ;; esac
    done
    exec /usr/bin/xcrun simctl --set "$MINI2_SIM_DEVICE_SET" "$@"
fi
exec /usr/bin/xcrun "$@"
''')
        xcrun.chmod(0o700)
    return dict(MINI2_TASK_HOME=str(paths["home"]),TMPDIR=str(paths["tmp"])+"/",
                CCACHE_DIR=str(paths["cache"]),CCACHE_BASEDIR=str(run/"work"),
                MINI2_DERIVED_DATA=str(paths["DerivedData"]),MINI2_MODULE_CACHE=str(paths["ModuleCache"]),
                CLANG_MODULE_CACHE_PATH=str(paths["ModuleCache"]),SWIFT_MODULECACHE_PATH=str(paths["ModuleCache"]),
                XDG_CACHE_HOME=str(paths["cache"]),MINI2_TASK_BIN=str(paths["bin"]))


def shared_execution(intent):
    return bool(intent.get("dynamic") and not intent.get("idleOnly") and
                (not intent.get("maxBootedSimulators") or intent.get("isolatedSimulators") is True))


@contextmanager
def execution_guard(run,dynamic):
    # The original runner's EX lock is still respected by concurrent SH runs.
    # Reconciliation takes the per-run EX lock, never another run's lock.
    with (ROOT/"execution.lock").open("a") as host, (run/"execution.lock").open("a") as lease:
        fcntl.flock(host, (fcntl.LOCK_SH if dynamic else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        fcntl.flock(lease,fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def execute(data):
    run = location(data["runId"])
    with execution_guard(run,shared_execution(data)):
        execute_owned(data)


def checkout_source(run, data):
    workspace = run / "work"
    command(["/usr/bin/git", "clone", "--no-checkout", str(run/"source.bundle"), str(workspace)], timeout=120)
    git = ["/usr/bin/git", "-C", str(workspace), "-c", "core.symlinks=true"]
    command([*git, "checkout", "--detach", data["commit"]], timeout=120)
    if "worktree.patch" in data["uploads"]:
        command([*git, "apply", "--index", "--binary", str(run/"worktree.patch")])

    # Check the actual checkout, including filesystem aliases, before the build
    # uses it. Resolve one component at a time without following symlinks.
    git_dir = (workspace/".git").lstat()
    for entry in command([*git, "ls-files", "--stage", "-z"]).split("\0"):
        if not entry.startswith("120000 "):
            continue
        name = entry.split("\t", 1)[1]

        def refuse(rule):
            raise RuntimeError(f"mini2 symlink refused: {json.dumps(name)} ({rule})")

        parts = []
        pending = name.split("/")[::-1]
        hops = 0
        missing_depth = None
        while pending:
            part = pending.pop()
            if part in ("", "."):
                continue
            if part == "..":
                if not parts:
                    refuse("target escapes tree")
                parts.pop()
                if missing_depth is not None and len(parts) < missing_depth:
                    missing_depth = None
                continue
            if missing_depth is not None:
                parts.append(part)
                continue
            candidate = workspace.joinpath(*parts, part)
            try:
                info = candidate.lstat()
            except (FileNotFoundError, NotADirectoryError):
                parts.append(part)
                missing_depth = len(parts)
                continue  # Keep checking confinement if this component later appears.
            if (info.st_dev, info.st_ino) == (git_dir.st_dev, git_dir.st_ino):
                refuse("target enters Git metadata")
            if stat.S_ISLNK(info.st_mode):
                hops += 1
                if hops > 32:
                    refuse("too many symlink hops")
                target = os.readlink(candidate)
                if os.path.isabs(target):
                    refuse("target must be relative")
                pending.extend(target.split("/")[::-1])
            else:
                parts.append(part)
        else:
            if not parts:
                refuse("unsafe resolved target path")
    return workspace


def nested_sandbox_failed(file):
    marker = b"sandbox_apply: Operation not permitted"
    tail = b""
    with file.open("rb") as stream:
        while block := stream.read(65536):
            block = tail + block
            if marker in block:
                return True
            tail = block[1-len(marker):]
    return False


def active_simulators(project=None):
    devices = json.loads(command(["/usr/bin/xcrun", "simctl", "list", "devices", "--json"], timeout=4))["devices"]
    active = set()
    for group in devices.values():
        for device in group:
            if device["state"] in ("Booted", "Booting", "Shutting Down"):
                active.add(str(uuid.UUID(device["udid"])).upper())
    if project:
        active.update(str(uuid.UUID(row["udid"])).upper() for row in managed_simulators(project)
                      if row["state"] in ("Booted","Booting","Shutting Down"))
    return active


def simulator_families(rows, own, known, project=None, *, device_set=None):
    """Map a simulator UDID to its launchd_sim, then walk host PPIDs."""
    candidates = {pid for pid, row in rows.items() if row["command"] == "launchd_sim"}
    if not candidates:
        return set(), set()
    links = command(["/bin/ps", "-U", str(os.getuid()), "-o", "pid=,ppid="])
    parents = {}
    children = {}
    for line in links.splitlines():
        pid, ppid = map(int, line.split())
        parents[pid] = ppid
        children.setdefault(ppid, []).append(pid)
    for pid in candidates - set(known.values()):
        args = process_argv(pid)
        for udid in own:
            if any(udid in arg.upper().split("/") for arg in args[1:]):
                known[udid] = pid
    for udid in sorted(own):
        if known.get(udid) in candidates:
            continue
        # Some runtimes omit the UDID from launchd_sim's argv. Resolve host
        # PIDs via this exact device's launchctl domain (no labels or args kept).
        try:
            managed=[row for row in managed_simulators(project) if row["udid"].upper()==udid] if project else []
            prefix=["--set",str(device_set)] if device_set else ["--set",managed[0]["set"]] if managed else []
            labels = command(["/usr/bin/xcrun", "simctl", *prefix, "spawn", udid, "/bin/launchctl", "list"], timeout=2)
        except (OSError, subprocess.SubprocessError):
            continue
        roots = set()
        for line in labels.splitlines():
            first = line.split(maxsplit=1)[0] if line.strip() else ""
            if not first.isdecimal(): continue
            pid = int(first)
            visited = set()
            while pid in parents and pid not in visited:
                if pid in candidates:
                    roots.add(pid); break
                visited.add(pid)
                pid = parents[pid]
        if len(roots) == 1:
            known[udid] = next(iter(roots))
    matched = {udid for udid in own if known.get(udid) in candidates}
    family = {known[udid] for udid in matched}
    pending = list(family)
    while pending:
        for pid in children.get(pending.pop(), ()):
            if pid not in family:
                pending.append(pid); family.add(pid)
    return family, matched


class RunSimulators:
    def __init__(self, run, limit, project=None, *, isolated=False):
        self.run, self.limit = run, limit
        self.project = project
        self.isolated = isolated
        self.baseline = set() if isolated else self.inventory()
        if isolated and private_simulators(self.run):
            raise RuntimeError("new simulator set is not empty")
        self.owned = set()
        self.active = set()
        self.unmapped = set()
        self.roots = {}
        if limit:
            self.record()

    def inventory(self):
        if self.isolated:
            return set(private_simulators(self.run, active_only=True))
        if self.limit:
            return active_simulators(self.project) if self.project else active_simulators()
        return set()

    def refresh(self):
        self.active = self.inventory() - self.baseline
        new = self.active - self.owned
        self.owned.update(new)
        self.roots = {udid: pid for udid, pid in self.roots.items() if udid in self.active}
        if new:
            self.record()
        return self.active

    def record(self):
        atomic(self.run/"simulators.json", dict(limit=self.limit, baseline=sorted(self.baseline), owned=sorted(self.owned),
               **({"managedProject":self.project} if self.project else {}),
                **({"isolated":True} if self.isolated else {})))

    def summary(self):
        return dict(limit=self.limit, baseline=sorted(self.baseline), owned=sorted(self.owned),
                    unattributed=sorted(self.unmapped))


def private_sim_command(run, *args, timeout=8):
    device_set = run/SIMULATOR_SET
    if device_set.is_symlink() or not device_set.is_dir():
        raise CleanupUnproved("private simulator set missing or replaced; retained")
    return command(["/usr/bin/xcrun", "simctl", "--set", str(device_set), *args], timeout=timeout)


def private_simulators(run, *, active_only=False):
    groups = json.loads(private_sim_command(run, "list", "devices", "--json"))["devices"]
    return {str(uuid.UUID(device["udid"])).upper() for devices in groups.values() for device in devices
            if not active_only or device["state"] != "Shutdown"}


def clean_private_simulators(run):
    # A fresh UUID-owned set has no baseline. Read back in that exact set even
    # if the payload exited before the supervisor first saw its device boot.
    requested = sorted(private_simulators(run, active_only=True))
    for udid in requested:
        try: private_sim_command(run, "shutdown", udid)
        except subprocess.SubprocessError: pass  # Exact readback decides.
    deadline = time.monotonic() + 12
    while private_simulators(run, active_only=True):
        if time.monotonic() >= deadline:
            raise CleanupUnproved("private simulator shutdown unverified; retained")
        time.sleep(0.5)
    devices = sorted(private_simulators(run))
    for udid in devices:
        private_sim_command(run, "delete", udid)
    if private_simulators(run):
        raise CleanupUnproved("private simulator removal unverified; retained")
    return dict(limit=1, shutdownRequested=requested, deleted=devices, remaining=[], isolated=True)


def clean_simulators(run):
    state = run_file(run, "simulators.json", optional=True)
    if state is None:
        return None
    # Never issue a shutdown for a baseline or unobserved post-run boot.
    baseline = set(state["baseline"])
    owned = set(state["owned"]) - baseline
    project=state.get("managedProject")
    inventory=lambda: active_simulators(project) if project else active_simulators()
    managed={row["udid"].upper():row for row in managed_simulators(project)} if project else {}
    requested = sorted(inventory() & owned)
    for udid in requested:
        prefix=["--set",managed[udid]["set"]] if udid in managed else []
        try: command(["/usr/bin/xcrun", "simctl", *prefix, "shutdown", udid], timeout=8)
        except subprocess.SubprocessError: pass  # The exact post-state decides.
    deadline = time.monotonic() + 12
    while (active := inventory() - baseline) & owned and time.monotonic() < deadline:
        time.sleep(0.5)
    if active:
        raise CleanupUnproved("new simulators still active or ownership unproved; retained")
    return dict(limit=state["limit"], shutdownRequested=requested, remaining=[])


def request_cancel(data):
    run=location(data["runId"],create=False)
    intent=run_file(run,"intent.json")
    if intent.get("runId") != data["runId"] or intent.get("slot") != data["slot"]:
        raise RuntimeError("remote run identity mismatch")
    marker=os.open(run/"yield-requested",os.O_WRONLY|os.O_CREAT|os.O_NOFOLLOW,0o600)
    os.close(marker)
    print(json.dumps(dict(runId=data["runId"],requested=True)))


def execute_owned(data):
    run = location(data["runId"])
    intent = json.loads((run / "intent.json").read_text())
    if intent != data: raise RuntimeError("launch intent mismatch")
    if os.path.lexists(run/"launched") or os.path.lexists(run/"clean.json"):
        raise RuntimeError("launch replay or launch after cleanup")
    snapshot = data.get("snapshot")
    disk = data["diskGiB"]
    if snapshot:
        uploaded = snapshot["tarBytes"] + snapshot["manifestBytes"]
        if (uploaded + snapshot["bytes"]) / GIB >= disk:
            raise RuntimeError("mini2 snapshot exceeds reserved disk space")
        disk -= uploaded / GIB
    sample = disk_gate(disk, launch_limits(data)["diskFloorGiB"])
    launch_gate(sample,data)
    if snapshot:
        verify_offline()
        workspace = unpack_snapshot(run, snapshot)
        print(f"Verified relocated snapshot: {snapshot['entryCount']} entries; TCP and DNS probes denied", flush=True)
    else:
        workspace = checkout_source(run, data)
    captured_at_usec = time.time_ns()//1000
    before = processes(tolerant=True)
    if os.getpid() not in before: before[os.getpid()] = stable_identity(os.getpid())
    # Original parents of already-existing processes also predate this run.
    # This records launchd's generation without inspecting a root-owned process.
    ownership={version:False for row in before.values() for version in (row["version"],row["originalParentVersion"])}
    ownership[before[os.getpid()]["version"]]=True
    boot = command(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"])
    atomic(run/"baseline.json", dict(boot=boot, processes=before, capturedAtUsec=captured_at_usec))
    cancelled = False
    timed_out = False
    def cancel(*_):
        nonlocal cancelled
        cancelled = True
    for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT): signal.signal(sig, cancel)
    start = time.monotonic()
    deadline = start + data["timeoutSec"]
    tracked = {}
    failure = None
    errors = []
    peak_tree_rss = 0
    build_settings = data.get("buildSettings")
    cores = data.get("cores", 4)
    isolated = data.get("isolatedSimulators") is True
    task_env = isolation(run, offline=bool(snapshot), build_settings=build_settings, isolated_simulators=isolated,
                         refuse_simulators=data.get("refuseSimBoot") is True)
    if isolated:
        if not data.get("dynamic") or data.get("maxBootedSimulators") != 1 or data.get("simProject") or data.get("simManagedProject"):
            raise RuntimeError("invalid isolated simulator intent")
        (run/SIMULATOR_SET).mkdir(mode=0o700, exist_ok=False)
        task_env["MINI2_SIM_DEVICE_SET"] = str(run/SIMULATOR_SET)
        task_env["MINI2_SIM_NAME"] = "kit-" + run.name
    managed_project=data.get("simProject") or data.get("simManagedProject")
    simulators = RunSimulators(run, data.get("maxBootedSimulators", 0), managed_project, isolated=isolated)
    task_env["MINI2_MAX_BOOTED_SIMULATORS"] = str(simulators.limit)
    priced={"simBoot":data["simBoot"]} if data.get("simBoot") else {}
    if priced and data.get("simBootStartsOnExecute"):
        priced=sim_begin(priced)
    usage = TreeUsage(data["runId"], cores,alert_suppressed=lambda at:sim_alert_suppressed(priced,at))
    simulator_over = False
    unknown_owned = set()
    # The account's toolchain setup may define cache/parallelism defaults. Task
    # values win after setup, including in the inherited child environment.
    setup = shlex.quote(str(Path.home()/".mini2-env.sh"))
    launch = (f'read -r ready && . {setup} && export '
              + ' '.join(name+'='+shlex.quote(value) for name,value in task_env.items())
              + ' HOME="$MINI2_TASK_HOME" PATH="$MINI2_TASK_BIN:$PATH" && exec "$@"')
    shell = ["/bin/bash", "-e", "-c", data["command"]]
    if data.get("simProject"):
        shell=["/usr/bin/python3",str(run/"bin/kit-sim.py"),"run","--project",data["simProject"],"--",*shell]
    if snapshot:
        shell = [*OFFLINE_SANDBOX, *shell]
    with (run/"build.log").open("xb") as log:
        (run/"launched").touch(exist_ok=False)
        before_spawn = time.time_ns()//1000
        child = subprocess.Popen(["/bin/bash", "-c", launch, "mini2", *shell],
                                 cwd=workspace, stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, start_new_session=True,
                                 env={**os.environ, **task_env})
        spawn = dict(pid=child.pid, pgid=child.pid, sid=child.pid, beforeUsec=before_spawn)
        process = dict(boot=boot, spawn=spawn, leader=None, supervisor=before[os.getpid()])
        atomic(run/"process.json", process)
        leader = None

        def scan():
            nonlocal leader
            unreadable = set()
            current = processes(tolerant=True, unknown=unreadable)
            observed = current.get(child.pid)
            if not leader and child.returncode is None and observed and observed["pgid"] == child.pid:
                leader = observed
                tracked[child.pid] = leader
                ownership[leader["version"]] = True
                atomic(run/"process.json", {**process, "leader": leader})
            family = task_family(current, ownership, spawn, leader)
            family.pop(os.getpid(), None)
            unresolved = unreadable & tracked.keys()
            return current, family, unresolved, unreadable

        # Record the spawn before the child is allowed to execute the payload.
        # An unreadable generation is not a reason to kill a live child.
        try: scan()
        except IDENTITY_UNKNOWN: pass
        try:
            child.stdin.write(b"ready\n"); child.stdin.close()
        except BrokenPipeError: pass
        samples = [sample]
        last_sample = last_scan = -math.inf
        family = {}
        while child.poll() is None:
            now = time.monotonic()
            if now - last_scan >= 1:
                last_scan = now
                try:
                    _, family, unresolved, unreadable = scan()
                    tracked.update(family)
                    unknown_owned.update(unresolved)
                except IDENTITY_UNKNOWN:
                    family, unreadable = {}, set()
            if now - last_sample >= TREE_SAMPLE_SECONDS:
                last_sample = now
                try:
                    table = tree_ps()
                    active = simulators.refresh()
                    simulator_over = len(active) > simulators.limit
                    sim_family, matched = simulator_families(table, active, simulators.roots,managed_project,device_set=run/SIMULATOR_SET if isolated else None) if active else (set(), set())
                    simulators.unmapped.update(active - matched)
                    reused = leader and child.pid in table and child.poll() is not None
                    group = {pid for pid, row in table.items() if not reused and row["pgid"] == spawn["pgid"]}
                    unknown_owned.update(group & unreadable)
                    rows = [row for pid, row in table.items() if pid in group or pid in family or pid in sim_family]
                    current_rss = sum(row["rss"] for row in rows)
                    peak_tree_rss = max(peak_tree_rss, current_rss)
                    usage.sample(rows, os.getloadavg()[0], lambda row: sampled_flags(row, family),
                                 unknown=len(group & unreadable), simulators=active, simulator_pids=sim_family)
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                    usage.unavailable()
                try: samples.append(metrics())
                except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                    if not errors: errors.append("host metrics sample unavailable")
            yielded = (run/"yield-requested").exists()
            if simulator_over or yielded or cancelled or time.monotonic() >= deadline:
                timed_out = not (cancelled or yielded or simulator_over)
                cancelled = not timed_out
                # Popen may safely stop its own unreaped child without relying on libproc.
                child.terminate()
                for row in list(tracked.values()):
                    if row["pid"] == child.pid: continue
                    try: signal_owned(row, signal.SIGTERM)
                    except IDENTITY_UNKNOWN: pass  # Settle still requires proof before release.
                try: child.wait(timeout=5)
                except subprocess.TimeoutExpired: child.kill()
                break
            time.sleep(0.2)
        try: code = child.wait(timeout=5)
        except subprocess.TimeoutExpired: code = 124; failure = "command-still-live"
    # Include descendants that changed groups, provided original-parent
    # attribution proves the run owns them. Open-file evidence alone never
    # authorizes signaling a process.
    stopped = []
    signals = {}
    def stop_owned(rows):
        nonlocal failure
        if failure == "process-identity-changed": return
        try: stop_recorded_children(rows, tracked, signals, stopped)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            failure = "process-identity-changed"

    def settle_scan():
        try:
            current, family, unresolved, unreadable = scan()
            group = {pid for pid, row in tree_ps().items() if row["pgid"] == spawn["pgid"]}
            return current, family, unresolved | (unreadable & group)
        except IDENTITY_UNKNOWN:
            return {}, {}, {spawn["pid"]}  # Missing proof, never signal.

    remaining, changed = settle(ownership, stop_owned=stop_owned, scan=settle_scan)
    if changed == "unknown": failure = "process-identity-unknown"
    elif changed: failure = "process-identity-changed"
    elif remaining and not failure: failure = "new-surviving-processes"
    if simulators.limit:
        try: simulator_over |= len(simulators.refresh()) > simulators.limit
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            errors.append("terminal simulator inventory unavailable")
    if simulator_over and code == 0:
        code = 1  # A short payload can finish between samples; keep its receipt nonzero.
    refused_boot = (run/REFUSED_BOOT).exists()
    if refused_boot and code == 0:
        code = 1  # The command ignored the refusal; it did not run what it meant to run.
    atomic(run/"tracked.json", list(tracked.values()))
    atomic(run/"ownership.json",ownership)
    receipt = dict(spawn=spawn, runId=data["runId"], boot=boot, treeUsage=usage.summary(),
                   unknownOwnedObserved=sorted(unknown_owned)[:64], simulators=simulators.summary(),
                   simulatorBudgetExceeded=simulator_over, yielded=bool(data.get("idleOnly") and (run/"yield-requested").exists()), exit=124 if timed_out else 143 if cancelled else code,
                   wallSec=time.monotonic()-start, cleanupReady=not failure, failure=failure,
                   cancelled=cancelled, timedOut=timed_out, samples=samples, evidenceErrors=errors,
                   remaining=describe_survivors(remaining.values()), stopped=stopped,
                   endedAt=time.time(), unrelatedObserved=sum(value is False for value in ownership.values()),
                   peakTreeRssBytes=peak_tree_rss, maxChildRssBytes=resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)
    if refused_boot:
        receipt["simBootRefused"] = True
    if build_settings:
        receipt["buildSettings"] = build_settings
    if snapshot:
        receipt.update(snapshot=snapshot, offline=True, networkProbes={"tcp": "denied", "dns": "denied"})
        if nested_sandbox_failed(run/"build.log"):
            receipt["nestedSandboxDenied"] = True
    else:
        receipt["commit"] = data["commit"]
    atomic(run/"receipt.json", receipt)
    print(json.dumps(receipt))


def app_is_unsigned(bundle):
    def raise_walk_error(error):
        raise error

    signing_entries = {"_codesignature", "embedded.mobileprovision"}
    for _, directories, files in os.walk(bundle, onerror=raise_walk_error):
        if signing_entries.intersection(name.casefold() for name in directories + files):
            return False
    return True


def collect(data):
    run = location(data["runId"])
    receipt = json.loads((run/"receipt.json").read_text())
    workspace = run/"work"
    artifacts = []
    for relative in data["artifacts"]:
        parts = Path(relative).parts
        if Path(relative).is_absolute() or not parts or any(p in ("..", ".") for p in parts):
            raise RuntimeError("unsafe artifact path: " + json.dumps(relative))
        file = workspace/relative
        if file.is_symlink() or file.resolve() != file.absolute():
            raise RuntimeError("artifact-rejected:unsafe-path: " + json.dumps(relative))
        if not file.is_file():
            kind="directory" if file.is_dir() else "nonregular" if file.exists() else "missing"
            raise RuntimeError("artifact-rejected:" + kind + ": " + json.dumps(relative))
        with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW), "rb") as stream:
            digest = hashlib.sha256()
            while block := stream.read(1024*1024):
                digest.update(block)
            item = dict(path=relative, size=os.fstat(stream.fileno()).st_size, sha256=digest.hexdigest())
        # Check the complete bundle on mini2, where unlisted files are visible.
        if file.name == "Info.plist" and file.parent.suffix == ".app":
            item["unsignedApp"] = app_is_unsigned(file.parent)
            if receipt.get("snapshot") and not item["unsignedApp"]:
                raise RuntimeError("signed app refused: " + json.dumps(relative))
        artifacts.append(item)
    atomic(run/"artifacts.json", artifacts)
    print(json.dumps(dict(receipt=receipt, artifacts=artifacts)))


def fetch(data):
    run = location(data["runId"])
    name = data["file"]
    allowed = {"build.log", "receipt.json", "artifacts.json"}
    if name not in allowed:
        artifacts = json.loads((run/"artifacts.json").read_text())
        if name not in {"work/"+a["path"] for a in artifacts}: raise RuntimeError("unlisted fetch")
    file = run/name
    if file.resolve() != file.absolute() or not file.is_file(): raise RuntimeError("unsafe fetch")
    with file.open("rb") as stream: shutil.copyfileobj(stream, sys.stdout.buffer)


def remove_owned_scratch(run, name):
    if name not in SCRATCH: raise RuntimeError("unlisted scratch directory")
    parent = os.open(run, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if os.fstat(parent).st_uid != os.geteuid(): raise RuntimeError("foreign run directory")
        try: info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError: return
        remove_owned_tree(parent, name, (info.st_dev, info.st_ino), "owned scratch")
    finally:
        os.close(parent)


class CleanupUnproved(RuntimeError):
    pass


def open_file_probe(run, deadline, uploads=()):
    for name in (*SCRATCH, *uploads):
        target = run/name
        try: info=target.lstat()
        except FileNotFoundError: continue
        directory=name in SCRATCH
        if info.st_uid != os.getuid() or not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)):
            raise RuntimeError("owned scratch or upload replaced")
        remaining = deadline - time.monotonic()
        if remaining <= 0: return dict(status="probe-timeout", holders=[])
        try:
            operands=["+D",str(target)] if directory else ["--",str(target)]
            opened = subprocess.run(["/usr/sbin/lsof", "-nP", "-Fpc", *operands],
                                    capture_output=True, text=True, errors="replace", timeout=min(15, remaining))
        except subprocess.TimeoutExpired:
            return dict(status="probe-timeout", holders=[])
        if opened.returncode == 1 and not opened.stdout and not opened.stderr: continue
        holders = {}
        pid = None
        for line in opened.stdout.splitlines():
            if re.fullmatch(r"p[0-9]+", line):
                pid = int(line[1:])
                holders[pid] = None
            elif line.startswith("c") and pid is not None:
                holders[pid] = line[1:]
        return dict(status="open-files" if holders and not opened.stderr else "probe-inconclusive",
                    holders=[dict(pid=pid, comm=comm) for pid, comm in holders.items()])
    return dict(status="clear", holders=[])


def prove_no_open_files(run, attempts, retry, uploads=()):
    deadline = time.monotonic() + 30
    phase = "clean" if retry else "reconcile"
    for delay in ((0, 0.5, 1, 2) if retry else (0,)):
        if delay: time.sleep(min(delay, max(0, deadline - time.monotonic())))
        probe = open_file_probe(run, deadline, uploads)
        if attempts is not None: attempts.append(dict(phase=phase, **probe))
        if probe["status"] == "clear": return
        if time.monotonic() >= deadline: break
    raise CleanupUnproved("open-file attribution not empty")


def clean(data):
    run = location(data["runId"], create=False)
    intent = run_file(run, "intent.json")
    if intent.get("runId") != data["runId"] or ("slot" in data and intent.get("slot") != data["slot"]):
        raise RuntimeError("remote run identity mismatch")
    with execution_guard(run,shared_execution(intent)):
        if data.get("neverLaunchedOnly") and os.path.lexists(run/"launched"):
            raise RuntimeError("launched run requires terminal evidence")
        print(json.dumps(clean_owned(data)))


def owned_uploads(intent):
    uploads = intent["uploads"]
    if not isinstance(uploads,dict) or set(uploads)-{"source.bundle","worktree.patch","snapshot.json","snapshot.tar"}:
        raise RuntimeError("unknown run upload")
    return uploads


def clean_owned(data, *, reconciled=False, attempts=None, waiver=None):
    run = location(data["runId"], create=False)
    if not run.exists(): raise RuntimeError("run evidence missing")
    intent = run_file(run,"intent.json")
    uploads = owned_uploads(intent)
    if (run/"work").is_symlink(): raise RuntimeError("workspace was replaced")
    if not os.path.lexists(run/"launched"):
        # The cleaner itself holds execution.lock; inspect only paths it may delete.
        if open_file_probe(run,time.monotonic()+30,uploads)["status"] != "clear":
            raise CleanupUnproved("upload or scratch still open")
        for name in SCRATCH:
            folder=run/name
            if folder.is_symlink(): raise RuntimeError("owned scratch replaced")
            remove_owned_scratch(run,name)
        for name in uploads: (run/name).unlink(missing_ok=True)
        receipt=dict(runId=data["runId"], clean=True, at=time.time(), neverLaunched=True)
        atomic(run/"clean.json",receipt); return receipt
    receipt = json.loads((run/"receipt.json").read_text())
    if not receipt["cleanupReady"] and not reconciled: raise CleanupUnproved("retained: cleanup unproved")
    baseline = json.loads((run/"baseline.json").read_text())
    if baseline["boot"] != command(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"]):
        raise RuntimeError("boot changed; reconciliation required")
    for row in json.loads((run/"tracked.json").read_text()):
        if recorded_process_present(row):
            if attempts is not None:
                label = describe_survivors([row])[0]["comm"]
                attempts.append(dict(phase="reconcile" if reconciled else "clean",
                                     status="recorded-process", holders=[dict(pid=row["pid"], comm=label)]))
            raise CleanupUnproved("recorded process is present; retained")
    # Scan every writable scratch tree, excluding the guard and evidence files.
    if waiver is None and data.get("artifactsVerified") is not True: raise RuntimeError("artifact retention not confirmed")
    simulator_cleanup = clean_private_simulators(run) if intent.get("isolatedSimulators") is True else None
    prove_no_open_files(run, attempts, retry=attempts is not None and not reconciled, uploads=uploads)
    if not simulator_cleanup:
        simulator_cleanup = clean_simulators(run)
    for name in SCRATCH:
        file = run/name
        if file.is_symlink(): raise RuntimeError("owned scratch replaced")
        remove_owned_scratch(run,name)
    for name in uploads:
        (run/name).unlink(missing_ok=True)
    result=dict(runId=data["runId"], clean=True, at=time.time())
    if simulator_cleanup is not None: result["simulatorCleanup"] = simulator_cleanup
    if waiver is not None: result["artifactWaiver"]=waiver
    if reconciled and data.get("automatic") is True: result["autoReconciled"]=True
    if attempts is not None: result["attempts"] = attempts
    atomic(run/"clean.json", result)
    return result


def finish(data):
    if data.get("artifactsVerified") is not True:
        raise RuntimeError("artifact retention not confirmed")
    run = location(data["runId"])
    intent = json.loads((run/"intent.json").read_text())
    with execution_guard(run, shared_execution(intent)):
        done = run/"clean.json"
        if done.exists():
            print(json.dumps(clean_receipt(done, data["runId"])))
            return
        attempts = []
        try:
            result = clean_owned(data, attempts=attempts)
        except CleanupUnproved as error:
            attempts.append(dict(phase="clean", status=str(error)))
            attempts.append(dict(phase="reconcile", status="started"))
            try:
                result = reconcile_owned({**data, "automatic": True}, inline=True, attempts=attempts)
            except RuntimeError as error:
                attempts.append(dict(phase="reconcile", status=str(error)))
                result = dict(runId=data["runId"], clean=False, attempts=attempts)
                atomic(run/"cleanup-attempts.json", result)
        print(json.dumps(result))


def clean_receipt(file, run_id):
    receipt = json.loads(file.read_text())
    if receipt.get("runId") != run_id or receipt.get("clean") is not True:
        raise RuntimeError("invalid cleanup receipt")
    return receipt


def reconciliation_baseline(run):
    baseline=json.loads((run/"baseline.json").read_text())
    if baseline["boot"] != command(["/usr/sbin/sysctl","-n","kern.bootsessionuuid"]):
        raise RuntimeError("boot changed; retained")
    return baseline


def survivor_state(run,run_id):
    """Read-only check, callable before acquiring any execution lock."""
    receipt=json.loads((run/"receipt.json").read_text())
    survivors=receipt.get("remaining")
    if (receipt.get("runId") != run_id or receipt.get("failure") != "new-surviving-processes"
            or not isinstance(survivors,list) or not survivors):
        raise RuntimeError("automatic reconciliation requires recorded survivors")
    if (run/"auto-reconcile-blocked.json").exists(): raise RuntimeError("recorded survivor identity changed; retained")
    alive=False
    for row in survivors:
        live=stable_identity(row["pid"])
        if live is None: continue
        if not same_process(row,live): return alive,row["pid"]
        alive=True
    return alive,None


def require_survivor_absence(run,run_id):
    alive,reused=survivor_state(run,run_id)
    if reused is not None:
        # Write a monotonic veto, not cleanup state. No host lock is needed to
        # remember a PID reuse observed during preflight.
        atomic(run/"auto-reconcile-blocked.json",dict(pid=reused,reason="process-identity-changed"))
        raise RuntimeError("recorded survivor identity changed; retained")
    if alive: raise RuntimeError("recorded survivor still present; retained")


def require_terminal_absence(run, run_id):
    """Retry an old identity observation only after every recorded PID is gone."""
    receipt=run_file(run,"receipt.json")
    if (receipt.get("runId") != run_id or type(receipt.get("exit")) is not int
            or receipt.get("cleanupReady") is not False or receipt.get("failure") not in ("process-identity-changed", "process-or-metric-evidence-unavailable")
            or receipt.get("remaining") != []):
        raise RuntimeError("terminal identity evidence missing; retained")
    tracked=run_file(run,"tracked.json")
    if not isinstance(tracked,list) or not tracked:
        raise RuntimeError("tracked process record missing; retained")
    for row in tracked:
        if stable_identity(row["pid"]) is not None:
            raise RuntimeError("recorded PID still present or reused; retained")


def require_automatic_absence(run, data):
    if data.get("retryTerminal") is True: require_terminal_absence(run,data["runId"])
    else: require_survivor_absence(run,data["runId"])


def reconcile(data):
    run=location(data["runId"])
    intent=json.loads((run/"intent.json").read_text())
    done=run/"clean.json"
    if data.get("automatic") is True and not done.exists():
        reconciliation_baseline(run)  # Never compare process identity across boots.
        require_automatic_absence(run,data)
    with execution_guard(run,shared_execution(intent)):
        if not data.get("inspect") and done.exists():
            print(json.dumps(clean_receipt(done,data["runId"]))); return
        print(json.dumps(reconcile_owned(data)))


def reconcile_owned(data, *, inline=False, attempts=None, waiver=None):
    run=location(data["runId"])
    baseline=reconciliation_baseline(run)
    automatic=data.get("automatic") is True
    if automatic:
        receipt = json.loads((run/"receipt.json").read_text())
        # Inline recovery of an otherwise healthy run can start with an open
        # file. When execution itself reported a failure, keep the watchdog's
        # survivor and PID reuse checks.
        if not inline or not receipt["cleanupReady"]:
            require_automatic_absence(run,data)
    current=processes()
    if (run/"ownership.json").exists():
        ownership={int(version):owned for version,owned in json.loads((run/"ownership.json").read_text()).items()}
    else:
        # Compatibility for staged runs: reconstruct only unchanged baseline
        # processes. A disappeared parent remains unknown, never presumed safe.
        ownership={version:False for pid,row in current.items()
                   if str(pid) in baseline["processes"] and baseline["processes"][str(pid)]["start"] == row["start"]
                   for version in (row["version"],row["originalParentVersion"])}
        for row in json.loads((run/"tracked.json").read_text()):
            if row["pid"] in current and current[row["pid"]]["start"] == row["start"]:
                ownership[current[row["pid"]]["version"]]=True
    remaining=attributed(current,ownership)
    ancestor=os.getpid()
    ancestors=set()
    while ancestor in current and ancestor not in ancestors:
        ancestors.add(ancestor)
        remaining.pop(ancestor,None); ancestor=current[ancestor]["ppid"]
    if data.get("inspect"):
        labels={}
        for pid in remaining:
            lib=ctypes.CDLL("/usr/lib/libproc.dylib")
            info=BSDInfo()
            if lib.proc_pidinfo(pid,3,0,ctypes.byref(info),ctypes.sizeof(info)) == ctypes.sizeof(info):
                labels[pid]=dict(name=info.name.decode(errors="replace"),comm=info.comm.decode(errors="replace"),status=info.status)
        return dict(remaining=list(remaining.values()),labels=labels,receipt=json.loads((run/"receipt.json").read_text()))
    if remaining: raise RuntimeError("unaccounted processes remain; retained")
    if automatic:
        captured=baseline.get("capturedAtUsec")
        if type(captured) is not int or captured<=0: raise RuntimeError("baseline capture time missing; retained")
        # A double-fork can hide the intervening parent's generation. Only the
        # manual path may proceed when newer same-uid work cannot be attributed.
        if any(pid not in ancestors and row["uid"]==os.getuid() and row["version"] not in ownership
               and row["start"][0]*1000000+row["start"][1]>captured for pid,row in current.items()):
            raise RuntimeError("unresolved process ancestry; retained")
    # A lost connection may leave no tracked record only if launch never began;
    # that case is handled separately by clean, never by this reconciliation.
    if not (run/"tracked.json").exists():
        raise RuntimeError("tracked process record missing; retained")
    return clean_owned(data, reconciled=True, attempts=attempts, waiver=waiver)


def waive_cleanup(data):
    run_id,slot,waiver=data["runId"],data["slot"],data["waiver"]
    reason=waiver.get("reason")
    if (set(waiver) != {"runId","slot","generation","approver","reason","boot","at"}
            or waiver.get("approver") != "9850afbb-edd7-492b-b885-913ccbf40020"
            or not isinstance(reason,str) or not reason.strip() or len(reason)>500 or re.search(r"[\x00-\x1f\x7f]",reason)
            or not isinstance(waiver.get("at"),str) or not waiver["at"]
            or str(uuid.UUID(waiver["generation"])) != waiver["generation"] or waiver.get("boot") != data.get("boot")):
        raise RuntimeError("invalid artifact waiver evidence")
    run=location(run_id,create=False)
    intent=run_file(run,"intent.json")
    if intent.get("runId") != run_id or intent.get("slot") != slot or waiver.get("runId") != run_id or waiver.get("slot") != slot:
        raise RuntimeError("remote run identity mismatch")
    with execution_guard(run,shared_execution(intent)):
        terminal=run_file(run,"receipt.json")
        boot=reconciliation_baseline(run)["boot"]
        if (not os.path.lexists(run/"launched") or terminal.get("runId") != run_id or terminal.get("boot") != boot
                or data.get("boot") != boot or type(terminal.get("exit")) is not int
                or terminal.get("cleanupReady") is not True or terminal.get("failure") is not None or terminal.get("remaining") != []):
            raise RuntimeError("waiver requires a clean terminal run on the original boot")
        done=run_file(run,"clean.json",optional=True)
        if done is not None:
            if done.get("runId") != run_id or done.get("clean") is not True or done.get("artifactWaiver") != waiver:
                raise RuntimeError("existing cleanup receipt does not match waiver")
        else:
            process=run_file(run,"process.json")
            if process.get("boot") != boot or any(not process.get(label) or recorded_process_present(process[label]) for label in ("leader","supervisor")):
                raise RuntimeError("waiver process evidence does not prove exit")
            done=reconcile_owned({"runId":run_id},waiver=waiver)
        print(json.dumps(done))


def run_file(run, name, *, optional=False):
    try:
        fd = os.open(run/name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        if optional: return None
        raise
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            raise RuntimeError("unsafe run evidence: " + name)
        return json.load(stream)


def inspect_run(run_id, expected, *, probe=True):
    run = location(run_id, create=False)
    if not run.exists(): return dict(runId=run_id, state="missing")
    intent = run_file(run, "intent.json")
    if intent.get("runId") != run_id or intent.get("slot") != expected:
        raise RuntimeError("remote run identity mismatch")
    done = run_file(run, "clean.json", optional=True)
    if done is not None and (done.get("runId") != run_id or done.get("clean") is not True):
        raise RuntimeError("invalid cleanup receipt")
    receipt = run_file(run, "receipt.json", optional=True)
    if receipt is not None and (receipt.get("runId") != run_id or type(receipt.get("exit")) is not int):
        raise RuntimeError("invalid terminal receipt")
    launched = os.path.lexists(run/"launched")
    scratch = [name for name in (*SCRATCH, *owned_uploads(intent)) if os.path.lexists(run/name)]
    result = dict(runId=run_id, state="clean" if done else "terminal" if receipt else "launched" if launched else "prepared",
                  receipt=done, terminal={k:receipt.get(k) for k in ("exit","failure","cleanupReady","cancelled","timedOut","boot")} if receipt else None,
                  scratch=scratch)
    if not probe: return result
    boot = command(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"])
    process = run_file(run, "process.json", optional=True)
    current = {}
    if process and process.get("boot") == boot:
        for label in ("leader", "supervisor"):
            row = process.get(label)
            if row: current[label] = {"pid":row["pid"], "alive":recorded_process_present(row)}
    probe = open_file_probe(run, time.monotonic()+25, owned_uploads(intent))
    return dict(result, boot=boot, sameBoot=process.get("boot")==boot if process else None, recorded=current, openFiles=probe)


def aborted_run_absence(run, run_id):
    baseline = reconciliation_baseline(run)
    captured = baseline.get("capturedAtUsec")
    process = run_file(run, "process.json")
    if type(captured) is not int or captured <= 0 or process.get("boot") != baseline["boot"]:
        raise RuntimeError("aborted run baseline missing; retained")
    records = [process.get(role) for role in ("leader", "supervisor")]
    if any(not isinstance(row, dict) or type(row.get("pid")) is not int or row["pid"] <= 1 for row in records):
        raise RuntimeError("aborted process record missing; retained")
    if (run/"tracked.json").exists():
        tracked = run_file(run, "tracked.json")
        if not isinstance(tracked, list): raise RuntimeError("invalid aborted tracking evidence")
        records += tracked
    for row in records:
        if stable_identity(row["pid"]) is not None:
            raise RuntimeError("aborted PID still present or reused; retained")
    current = processes()
    ownership = {version: False for row in baseline["processes"].values()
                 for version in (row["version"], row["originalParentVersion"])}
    for row in records: ownership[row["version"]] = True
    ancestors = set()
    pid = os.getpid()
    while pid in current and pid not in ancestors:
        ancestors.add(pid)
        ownership[current[pid]["version"]] = False
        pid = current[pid]["ppid"]
    remaining = attributed(current, ownership)
    if any(pid not in ancestors for pid in remaining):
        raise RuntimeError("aborted descendants still present; retained")
    if any(pid not in ancestors and row["uid"] == os.getuid() and row["version"] not in ownership
           and row["start"][0]*1000000 + row["start"][1] > captured for pid, row in current.items()):
        raise RuntimeError("aborted process ancestry unresolved; retained")
    return baseline


def recover_aborted(data):
    run = location(data["runId"], create=False)
    intent = run_file(run, "intent.json")
    if intent.get("runId") != data["runId"] or intent.get("slot") != data.get("slot") or data.get("artifactRequestEmpty") is not True:
        raise RuntimeError("aborted recovery requires exact empty artifact request")
    if (run/"receipt.json").exists() or not (run/"launched").exists():
        raise RuntimeError("aborted recovery requires a launched run without a terminal receipt")
    aborted_run_absence(run, data["runId"])
    with execution_guard(run, shared_execution(intent)):
        done = run_file(run, "clean.json", optional=True)
        if done is not None:
            if done.get("runId") != data["runId"] or done.get("abortedWithoutTerminal") is not True:
                raise RuntimeError("aborted cleanup receipt mismatch")
            print(json.dumps(done)); return
        baseline = aborted_run_absence(run, data["runId"])
        uploads = owned_uploads(intent)
        simulator_cleanup = clean_private_simulators(run) if intent.get("isolatedSimulators") is True else None
        prove_no_open_files(run, None, False, uploads=uploads)
        for name in SCRATCH: remove_owned_scratch(run, name)
        for name in uploads: (run/name).unlink(missing_ok=True)
        receipt = dict(runId=data["runId"], clean=True, at=time.time(), boot=baseline["boot"],
                       abortedWithoutTerminal=True, terminalExit=None)
        atomic(run/"clean.json", receipt)
        print(json.dumps(receipt))


def inspect(data):
    print(json.dumps([inspect_run(item["runId"],item["slot"],probe=data.get("probe",True)) for item in data["runs"]]))


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] in ("--help", "-h"):
        print("Usage: mini2_remote.py OPERATION JSON; operations: metrics facts inspect prepare receive execute collect fetch clean finish reconcile waive_cleanup request_cancel")
        sys.exit(0)
    operation, data = sys.argv[1], json.loads(sys.argv[2])
    if operation == "metrics": print(json.dumps(metrics()))
    elif operation == "facts": print(json.dumps(facts()))
    elif operation == "inspect": inspect(data)
    elif operation == "sim-list":
        namespace={"__name__":"kit_sim_metadata","SIM_BOOT_POLICY":SIM_BOOT_POLICY}
        exec(SIM_DEVICE_SOURCE,namespace)
        print(json.dumps(namespace["list_devices"](data.get("project"))))
    elif operation in ("prepare", "receive", "execute", "collect", "fetch", "clean", "finish", "reconcile", "waive_cleanup", "request_cancel", "recover_aborted"):
        globals()[operation](data)
    else: raise RuntimeError("unknown operation")
