"""Darwin host leases, one host transaction, no remote status I/O."""
import argparse
from contextlib import contextmanager
import datetime
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import plistlib
import re
import runpy
import shutil
import shlex
import sys
sys.dont_write_bytecode = True
import signal
import subprocess
import time
import uuid
from host_records import decision, evidence, completion
from host_samples import shared, basis, valid
from dynamic_capacity import headroom, reservation_totals, smaller_bypass, json_safe, numeric_metric, iso_timestamp, decaying_load1
from sim_boot_cost import SIM_BOOT_POLICY, sim_boot, sim_boot_active, sim_quiet, sim_admission_cost, sim_begin, sim_complete, sim_boot_kind, sim_default_notice
from xml.parsers.expat import ExpatError

HOST = "Bytedances-Mac-mini.local"
SLOT = "mini2-exec-1"
LEASE_ID = re.compile(r"mini2-exec-[1-9][0-9]*\Z")
MAX_BYPASS = 3
MONITOR_INTERVAL = 300
METRICS_TTL = 2 * MONITOR_INTERVAL
SIM_CAP = "xcode-ios-sim-compile"
DEVICE_CAP = "xcode-ios-device-compile-unsigned"
DEFAULT = dict(enabled=False, maintenance=False, load5Limit="derived", minAvailableGiB="derived",
               minFreeGiB=20, owner="9850afbb-edd7-492b-b885-913ccbf40020", generation=0)
ROW = SLOT + "\tremote\tnever\t-\tSecond Mac mini bytedance@" + HOST + " os=darwin arch=arm64 cores=10 ram=32GiB iface=usb-ncm\n"


def root_dir():
    return Path(os.environ.get("RES_DIR") or os.environ.get("RULES_SHARED") or Path.home()/".claude/orchestrator/_shared")


def read(file, default=None):
    try:
        info = file.stat()
        if file.is_symlink() or not file.is_file() or info.st_size > 1024*1024:
            raise ValueError("unsafe mini2 state file")
        value=json.loads(file.read_text())
        if not isinstance(value,dict): raise ValueError("invalid mini2 state shape")
        return value
    except FileNotFoundError: return default


def atomic(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    tmp = file.with_name(file.name+"."+str(uuid.uuid4())+".tmp")
    with tmp.open("x") as stream:
        json.dump(value, stream)
        stream.flush(); os.fsync(stream.fileno())
    os.replace(tmp, file)


@contextmanager
def guard(root,name="mini2.guard"):
    root.mkdir(parents=True, exist_ok=True)
    with (root/name).open("a") as file:
        fcntl.flock(file, fcntl.LOCK_EX)
        yield


def allocator_invocation(args):
    """Peel known launchers; None means the command cannot be classified."""
    while args:
        launcher=Path(args[0]).name
        index=1
        if launcher=="env":
            while index<len(args):
                option=args[index]
                if option=="--": index+=1; break
                if option in ("-i","--ignore-environment","-"): index+=1
                elif option in ("-u","--unset","-C","--chdir"):
                    if index+1>=len(args): return None
                    index+=2
                elif option in ("-S","--split-string"):
                    if index+1>=len(args): return None
                    try: args=args[:index]+shlex.split(args[index+1])+args[index+2:]
                    except ValueError: return None
                elif option.startswith(("--unset=","--chdir=")) or re.match(r"^-[uC].+",option): index+=1
                elif re.match(r"^[A-Za-z_][A-Za-z0-9_]*=",option): index+=1
                elif option.startswith("-"): return None
                else: break
        elif launcher in ("bash","sh","zsh") or re.fullmatch(r"python[0-9.]*",launcher):
            shell=launcher in ("bash","sh","zsh")
            while index<len(args):
                option=args[index]
                if option=="--": index+=1; break
                if not option.startswith(("-","+")): break
                if shell:
                    if option in ("-o","+o","--rcfile","--init-file"):
                        if index+1>=len(args): return None
                        index+=2
                    elif option in ("--noprofile","--norc","--posix","--restricted","--verbose"): index+=1
                    elif re.fullmatch(r"[-+][abefhiklmnprtuvxBCEHPT]+",option):
                        index+=1
                    else: return None
                elif option in ("-B","-u","-I","-s","-S","-E","-O","-OO","-q"): index+=1
                elif option in ("-W","-X"):
                    if index+1>=len(args): return None
                    index+=2
                elif option.startswith(("-W","-X")) and len(option)>2: index+=1
                else: return None
        else:
            return args if launcher in ("res","mini2_control.py","local_control.py") else None
        args=args[index:]
    return None


def agent_runtime(executable,argv):
    """Only ps comm identifies an agent; a prose argv mention never does."""
    name=Path(executable).name
    if name in ("codex","claude"): return True
    if name!="node" or not argv or Path(argv[0]).name!="node": return False
    index=1
    while index<len(argv):
        option=argv[index]
        if option=="--": index+=1; break
        if option in ("--eval","--print") or option.startswith(("-e","-p","--eval=","--print=")): return False
        if option in ("-r","--require","--import","--loader","--experimental-loader"):
            index+=2
        elif option.startswith("-"): index+=1
        else: break
    return index<len(argv) and Path(argv[index]).name in ("codex-worker.mjs","route.mjs")


def process_ancestry():
    table=subprocess.check_output(["/bin/ps","-ax","-o","pid=,ppid="],text=True,timeout=3)
    parents={}
    for line in table.splitlines():
        fields=line.split()
        if len(fields)==2 and all(field.isdigit() for field in fields):
            parents[int(fields[0])]=int(fields[1])
    # The launching shell can contain the migration brief/heredoc in its argv.
    # Exempt only this chain, never descendants or unrelated wrapper processes.
    ancestors={os.getpid()}
    pid=os.getppid()
    while pid>0 and pid not in ancestors:
        ancestors.add(pid)
        pid=parents.get(pid,0)
    return ancestors


def allocator_processes(kind):
    ancestors=process_ancestry()
    table=subprocess.check_output(["/bin/ps","-axww","-o","pid=,comm=,args="],text=True,timeout=3)
    result=[]
    for line in table.splitlines():
        fields=line.strip().split(None,2)
        if len(fields)!=3 or fields[0].isdigit() and int(fields[0]) in ancestors: continue
        command=fields[2]
        try: argv=shlex.split(command)
        except ValueError: argv=[]
        if agent_runtime(fields[1],argv): continue
        if "RES_BUILD_PROCESS_SOURCE" in command:
            result.append("pid="+fields[0]+" legacy inline allocator"); continue
        args=allocator_invocation(argv)
        if args is None:
            # ps does not preserve argv quoting. Opaque wrappers, inline shell
            # commands and malformed input must not hide an allocator waiter;
            # separators and extra arguments need not keep its action adjacent.
            scripts=r"(?:res|mini2_control\.py|local_control\.py)"
            shaped=(any(Path(part).name in ("res","mini2_control.py","local_control.py") for part in argv)
                    or re.search(r"(?:^|[\s\"';|])[^\s\"';|]+/"+scripts+r"(?=$|[\s\"';|])",command)
                    or re.search(r"(?:^|[;&|]|\s-[A-Za-z]*c[A-Za-z]*\s+[\"']?)\s*"+scripts+r"(?=$|[\s\"';|])",command)
                    or re.search(r"(?:^|[\s\"';|])"+scripts+r"(?=$|[\s\"';|])",command))
            if shaped:
                result.append("pid="+fields[0]+" unclassified allocator")
            continue
        part=args[0]
        tail=args[1:]
        if tail and tail[0]=="mini2": tail=tail[1:]
        action=tail[0] if tail else ""; resource=tail[1] if len(tail)>1 else ""
        known={"take","wait","take-build","wait-build","wait-lane","wait-pool","status","holder","bind",
               "stage","configure","return","return-build","extend","slot-host","pool-capacity","devbox-registry",
               "reserved-disk","box-health","audit","release-dead","retain-remote","quarantine","unquarantine",
               "report-infra","check-config","heavy-check","add","note","log"}
        if action not in known or action in ("take","wait","wait-pool") and not resource:
            result.append("pid="+fields[0]+" unclassified allocator"); continue
        local=action in ("take-build","wait-build","wait-lane") or action in ("take","wait") and resource.startswith("heavy-") or action=="wait-pool" and resource in ("local","local-light","local-build")
        mini=action in ("take","wait") and resource.startswith("mini2-exec-") or action=="wait-pool" and resource=="mini2" or part.endswith("mini2_control.py") and action in ("take","wait","wait-pool")
        if (local if kind=="local" else mini):
            result.append("pid="+fields[0]+" "+kind+" allocator")
    return result


def refuse_legacy_allocators(root,kind):
    blockers=allocator_processes(kind)
    paths=([*root.glob("build-waiters/*/info"),*root.glob("lane-waiters/*/info")]
           if kind=="local" else [*root.glob("mini2-waiters/*.json"),*root.glob("pool-waiters/mini2/*/info")])
    for file in paths:
        value=read(file,{}) if file.suffix==".json" else dict(line.split("\t",1) for line in file.read_text().splitlines() if "\t" in line)
        pid=value.get("controller",value.get("pid"))
        if value.get("host",os.uname().nodename)!=os.uname().nodename or not str(pid).isdigit() or int(pid)<=1 or process_start(int(pid)) is not None:
            blockers.append(file.parent.name+" pid="+(str(pid) if str(pid).isdigit() else "unknown"))
    if kind=="local":
        file=root/".build-admission.lock"
        if file.exists():
            pid=file.read_text().strip()
            if not pid.isdigit() or int(pid)<=1 or process_start(int(pid)) is not None: blockers.append(".build-admission.lock pid="+(pid if pid.isdigit() else "unknown"))
    if blockers: raise ValueError("legacy allocators waiting or mid-transaction: "+", ".join(sorted(set(blockers)))+"; stop and restart these allocator commands using the installed controller before retrying migration")


@contextmanager
def allocator_switch(root,kind):
    # Admission holds a shared lock from allocator selection through its entire
    # transaction/wait. Migration never waits behind it or races that selection.
    with (root/("."+kind+"-allocator-switch.guard")).open("a") as file:
        try: fcntl.flock(file,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            blockers=allocator_processes(kind)
            if tool:=shutil.which("lsof"):
                try:
                    listing=subprocess.run([tool,"-w","-t",str(root/("."+kind+"-allocator-switch.guard"))],capture_output=True,text=True,timeout=3)
                    blockers.extend("pid="+pid+" "+kind+" allocator switch holder" for pid in listing.stdout.splitlines() if pid.isdigit() and pid!=str(os.getpid()))
                except (OSError,subprocess.TimeoutExpired): pass
            raise ValueError("allocator selection/transaction active: "+", ".join(blockers or [kind+" allocator"])+"; stop and restart these allocator commands using the installed controller before retrying migration")
        yield


def config(root):
    value = read(root/"mini2-config.json", DEFAULT.copy())
    if not isinstance(value, dict) or set(value) != set(DEFAULT): raise ValueError("invalid mini2 config schema")
    for name in ("enabled", "maintenance"):
        if type(value[name]) is not bool: raise ValueError("invalid mini2 switch")
    for name, limit in (("load5Limit", 6), ("minAvailableGiB", 16), ("minFreeGiB", 20)):
        v = value[name]
        if v == "derived" and name != "minFreeGiB": continue
        if type(v) not in (int, float) or not math.isfinite(v) or v <= 0:
            raise ValueError("invalid mini2 threshold")

    if not isinstance(value["owner"], str) or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,200}", value["owner"]):
        raise ValueError("invalid mini2 owner")
    if type(value["generation"]) is not int or value["generation"] < 0: raise ValueError("invalid mini2 generation")
    return value


def fresh(value, now, ttl):
    return numeric_metric(value) is not None and 0 <= now-value < ttl


def registry_row(root):
    rows = [line.split("\t") for line in (root/"resources.tsv").read_text().splitlines()
            if line.startswith(SLOT+"\t")]
    if len(rows) != 1 or len(rows[0]) != 5 or rows[0][1] != "remote" or rows[0][3] != "-":
        raise ValueError("mini2 row missing or invalid")
    if "bytedance@"+HOST not in rows[0][4]: raise ValueError("mini2 registry host mismatch")
    return rows[0]


def dynamic_row(row):
    return "dynamic-host" in row[4].split()


def lease_holds(root):
    return sorted(p for p in (root/"locks").glob("mini2-exec-*.d") if LEASE_ID.fullmatch(p.name[:-2]))


def weights(args):
    native = not args.need or set(args.need.split(",")) <= {"cmake-native"}
    profile = args.profile or ("light" if native else "heavy")
    if profile not in ("heavy", "light"): raise ValueError("--profile heavy|light required")
    defaults = (1, 1, 8) if profile == "light" and native else (4, 8, 16)
    result = tuple(default if value is None else value for default, value in zip(defaults,
                   (getattr(args,"cores",None), getattr(args,"mem_gib",None),args.disk_gib)))
    if any(type(v) not in (int,float) or not math.isfinite(v) or v < 0 for v in result):
        raise ValueError("invalid claim weight")
    if result[0] < 0.25 or result[1] < 0.25: raise ValueError("claim weight below minimum")
    # Bill whole cores for placement; the reservation is not a tool setting.
    return (math.ceil(result[0]), *result[1:])


def reservation_leases(root):
    holds=lease_holds(root)+list((root/"mini2-pending").glob("*/hold"))
    leases=[read(hold/"lease.json",{}) for hold in holds]
    # Normalize older fractional reservations without rewriting the lease.
    for lease in leases:
        cost=lease.get("weights")
        if isinstance(cost,list) and len(cost)==3 and numeric_metric(cost[0],True) is not None:
            lease["weights"]=[math.ceil(cost[0]),*cost[1:]]
    return leases


def reserved(root):
    return reservation_totals(reservation_leases(root))


def process_start(pid):
    result=subprocess.run(["/bin/ps","-p",str(pid),"-o","stat=","-o","lstart="],capture_output=True,text=True,timeout=5)
    if result.returncode==1 and not result.stdout: return None
    if result.returncode!=0 or not result.stdout.strip(): raise ValueError("local process identity unavailable")
    state,*born=result.stdout.strip().split()
    return None if state.startswith("Z") else " ".join(born)


def local_alive(lease):
    if lease.get("host") != os.uname().nodename: return True
    pid = lease.get("pid")
    if type(pid) is not int or pid <= 1: return True
    try:
        current=process_start(pid)
    except (ValueError,OSError,subprocess.TimeoutExpired): return True
    return current is not None and (not lease.get("pid_start") or lease["pid_start"] == current)


def reap_dead(root, holds=None):
    for hold in lease_holds(root) if holds is None else holds:
        lease = read(hold/"lease.json", {})
        if local_alive(lease): continue
        # Old runner holds have no dispatch marker: never assume those safe.
        if lease.get("dispatch") == "unbound":
            shutil.rmtree(hold)
            completion(root,HOST,hold.name[:-2],lease,True)
            journal(root,"reclaim-dead",lease.get("by","?"),slot=hold.name[:-2])
        else:
            pending = root/"mini2-pending"/hold.name[:-2]
            pending.mkdir(parents=True,exist_ok=True)
            try: marker=read(pending/"pending.json")
            except (ValueError,OSError): continue
            if (pending/"hold").exists() or (marker is not None and marker.get("lease") != lease): continue
            if marker is None:
                atomic(pending/"pending.json",dict(lease=lease,reason="dead-holder-remote-unconfirmed",at=time.time()))
            # Move it out of active holds, but charge its reservation and prevent
            # ID reuse until a receipt confirms remote cleanup.
            os.replace(hold,pending/"hold")


def pending_cleanup(root):
    return (root/"mini2-cleanup-pending.json").exists()


def stored_lease(root,resource):
    return read(root/"locks"/(resource+".d")/"lease.json",None) or read(root/"mini2-pending"/resource/"hold"/"lease.json",{})


def pending_candidate(root, slot):
    if not LEASE_ID.fullmatch(slot or ""): raise ValueError("invalid pending mini2 slot")
    pending=read(root/"mini2-pending"/slot/"pending.json",{})
    lease=stored_lease(root,slot)
    if (pending.get("lease") != lease or lease.get("slot") != slot or lease.get("dispatch") != "bound"
            or lease.get("remote_cleanup_required") != "1"
            or any(not isinstance(lease.get(k),str) or not lease[k] for k in ("out","by","runId","generation"))
            or not Path(lease["out"]).is_absolute() or local_alive(lease)):
        raise ValueError("no matching dead dispatched mini2 holder")
    return {k:lease[k] for k in ("out","by","slot","runId","generation")}


def recovery_reason(value):
    return value if isinstance(value,str) and re.fullmatch(r"[a-z][a-z0-9-]{0,39}(?::[a-z][a-z0-9-]{0,23})?",value) else "cleanup-unconfirmed"


def retry_file(root, slot):
    return root/"mini2-retry"/(slot+".json")


def retry_state(root, lease):
    try:
        state=read(retry_file(root,lease["slot"]),{})
        if state.get("generation") == lease["generation"] and state.get("runId") == lease["runId"]:
            return state
    except (KeyError, ValueError, OSError): pass
    return {}


def record_retry(root, candidate, reason, now=None):
    now=time.time() if now is None else now
    with guard(root):
        try:
            if pending_candidate(root,candidate["slot"]) != candidate: return
        except (ValueError,OSError): return
        state=retry_state(root,candidate)
        prior=state.get("failures",0)
        failures=min(5,1+prior) if type(prior) is int and prior>=0 else 1
        # 5, 10, 20, 40, then 60 minutes; never expire the reservation itself.
        atomic(retry_file(root,candidate["slot"]),dict(generation=candidate["generation"],runId=candidate["runId"],
               reason=recovery_reason(reason),failures=failures,at=now,nextAt=now+min(3600,300*2**(failures-1))))


def pending_reconciles(root, now=None, *, due_only=True):
    """Only a due, matching dispatched lease with a dead local holder can be retried."""
    now=time.time() if now is None else now
    with guard(root):
        if config(root)["maintenance"]: return []
        reap_dead(root)
        candidates=[]
        for file in sorted((root/"mini2-pending").glob("*/pending.json")):
            try:
                candidate=pending_candidate(root,file.parent.name)
                retry_at=numeric_metric(retry_state(root,candidate).get("nextAt"))
                if not due_only or retry_at is None or now>=retry_at: candidates.append(candidate)
            except (KeyError, ValueError, OSError): continue
        if not due_only:
            candidates.sort(key=lambda candidate: numeric_metric(retry_state(root,candidate).get("at")) or 0)
        return candidates


def pending_status(root, now):
    rows=[]
    for file in sorted((root/"mini2-pending").glob("*/pending.json")):
        slot=file.parent.name
        if not LEASE_ID.fullmatch(slot): continue
        row=dict(slot=slot, state="unverified")
        try:
            marker=read(file,{})
            lease=stored_lease(root,slot)
            if marker.get("lease") != lease or not lease: raise ValueError("mismatched lease")
            elapsed=age(marker,now)
            row.update(state="holder-not-proven-dead" if local_alive(lease) else "stale-cleanup",
                       at=iso_timestamp(marker.get("at")), ageSeconds=int(elapsed) if elapsed is not None else None,
                       reason=recovery_reason(retry_state(root,lease).get("reason",marker.get("reason"))),
                       **{k:lease.get(k) for k in ("project","task","by","runId")})
        except (ValueError, OSError): pass
        rows.append(row)
    return rows


def resolve(root, resource):
    if not resource or not LEASE_ID.fullmatch(resource): raise ValueError("unknown mini2 lease id")
    row = registry_row(root)
    known = resource == SLOT or dynamic_row(row) or (root/"locks"/(resource+".d")).exists() or (root/"mini2-pending"/resource).exists()
    if not known: raise ValueError("unknown mini2 lease id")
    approved = re.search(r"\bcaps=([a-zA-Z0-9_,.-]+)",row[4])
    return dict(slot=resource,host=HOST,user="bytedance",target="bytedance@"+HOST,
                kind="remote",cores=numeric_metric(read(root/"mini2-metrics.json",{}).get("cores"),True),memGiB=numeric_metric(read(root/"mini2-metrics.json",{}).get("totalGiB"),True),factsAt=iso_timestamp(read(root/"mini2-facts.json",{}).get("at")),
                resolverOnly=not dynamic_row(row) and resource != SLOT,root="/Users/bytedance/mac-build-runner",caps=approved[1].split(",") if approved else [],
                policy=row[2],dynamic=dynamic_row(row),category="LIGHT" if stored_lease(root,resource).get("profile")=="light" else "HEAVY")


def registry_slots(root):
    ids={SLOT}
    ids.update(hold.name[:-2] for hold in lease_holds(root))
    ids.update(p.name for p in (root/"mini2-pending").glob("*"))
    if dynamic_row(registry_row(root)):
        number=1
        while "mini2-exec-"+str(number) in ids: number+=1
        ids.add("mini2-exec-"+str(number))
    return [resolve(root,id) for id in sorted(ids)]


def metrics_fresh(sample, now, ttl):
    return sample.get("host")==HOST and fresh(sample.get("at"), now, ttl)


def metrics(root, now):
    cached=shared(root, HOST, now, darwin=True, minimum_ttl=METRICS_TTL, include_stale=True)
    # Keep rolling evidence while regularly sampled. Prefer a more recent
    # direct probe after the scheduled sample ages, not its stale predecessor.
    if metrics_fresh(cached,now,MONITOR_INTERVAL): return cached
    direct=read(root/"mini2-metrics.json", {})
    if not cached: return direct
    if metrics_fresh(direct,now,math.inf) and (not metrics_fresh(cached,now,math.inf) or direct["at"]>cached["at"]):
        return direct
    return cached


def exclusive_gate(root, *, require_empty=False):
    leases = reservation_leases(root)
    # Legacy simulator callers use the default or retained project set and
    # take the remote host lock exclusively through cleanup.
    if any(lease.get("idleOnly") or (lease.get("isolatedSimulators") is not True
           and (lease.get("maxBootedSimulators", 0) or sim_boot_active(lease))) for lease in leases):
        return "exclusive-mini2-run"
    if require_empty and (leases or pending_cleanup(root) or any((root/"mini2-pending").glob("*/pending.json"))):
        return "mini2-not-idle"
    return None


def link_gate(root, cfg, now, qualification):
    if not cfg["enabled"] and not qualification: return "disabled"
    if cfg["maintenance"]: return "maintenance"
    link = read(root/"mini2-link.json", {})
    if link.get("maintenance", True): return "link-maintenance"
    if not fresh(link.get("at"), now, MONITOR_INTERVAL) or link.get("link") != "UP": return "link-stale-or-down"


def refresh_metrics(root):
    # Reuse the monitor sampler's cable-only probe (8 seconds total), without
    # scanning other hosts, changing monitor state, or holding the lease guard.
    with guard(root,"mini2-metrics-refresh.guard"):
        now=time.time()
        if metrics_fresh(metrics(root,now),now,MONITOR_INTERVAL): return None
        try:
            sampler=runpy.run_path(str(Path(__file__).with_name("host-sampler.py")))
            row=dict(sampler["collect"]("mini2","",""), schema=1, host=HOST, at=now, ok=True)
            if not valid(row,HOST,True): return "invalid-sample"
            atomic(root/"mini2-metrics.json",dict(row,availableGiB=row["memAvailableGiB"]))
        except FileNotFoundError: return "sampler-unavailable"
        except (KeyError,ValueError): return "invalid-sample"
        except OSError: return "sampler-io-error"
        except subprocess.SubprocessError as error: return sampler["error_class"](error)
    return None


def admission(root, cfg, now, disk=0, need=(), qualification=False, cost=None, details=None,
              sim_kind=None, isolated_simulators=False, idle_only=False):
    if cost is not None: cost=(math.ceil(cost[0]),*cost[1:])
    if reason:=link_gate(root,cfg,now,qualification): return reason
    try:
        legacy_boot = SIM_CAP in need and sim_kind != 'none' and not isolated_simulators
        if reason:=exclusive_gate(root, require_empty=idle_only or legacy_boot): return reason
    except ValueError: return "legacy-or-incomplete-hold"
    sample = metrics(root, now)
    if details is not None: details.update(evidence(sample))
    if not metrics_fresh(sample,now,max(METRICS_TTL,numeric_metric(sample.get("sampleTTL")) or 0)):
        return "metrics-stale-or-foreign"
    if any(numeric_metric(sample.get(name)) is None for name in ("load5","availableGiB","freeGiB","pressure","swapGiB","compressorGiB")):
        return "invalid-metrics"
    for key in ("load5", "availableGiB", "freeGiB", "pressure", "swapGiB", "compressorGiB"):
        if type(sample.get(key)) not in (int, float) or not math.isfinite(sample[key]) or sample[key] < 0:
            return "invalid-metrics"
    limits = thresholds(cfg,sample)
    if limits is None: return "hardware-mismatch"
    if details is not None: details["limits"]=[*limits,cfg["minFreeGiB"]]
    empty = (not lease_holds(root) and not pending_cleanup(root)
             and not any((root/"mini2-pending").glob("*/pending.json")))
    idle_recovery = cost is not None and empty and decaying_load1(sample, limits[0])
    # A priced boot reserves the whole empty host, so the host's own idle load
    # is not a competing claim. Quiet means what the boot settle receipt means.
    quiet_boot = (cost is not None and empty and sim_kind in ("warm", "cold") and sim_quiet(sample)
                  and sample["load1"] <= limits[0] and metrics_fresh(sample, now, MONITOR_INTERVAL))
    if sample["load5"] > limits[0] and not idle_recovery and not quiet_boot: return "load5"
    if sample["availableGiB"] < limits[1]: return "memory"
    if sample["freeGiB"]-disk < cfg["minFreeGiB"]: return "disk"
    if sample["pressure"] != 1: return "pressure"
    facts = read(root/"mini2-facts.json", {})
    if not fresh(facts.get("at"), now, 3600) or facts.get("host") != HOST: return "facts-stale-or-foreign"
    if not set(need) <= set(facts.get("caps", [])): return "capability"
    if pending_cleanup(root): return "cleanup-pending"
    if cost is None and (any(hold.name != SLOT+".d" for hold in lease_holds(root)) or any((root/"mini2-pending").glob("*/pending.json"))): return "dynamic-leases-draining"
    if cost is not None:
        if sample.get("arch") != "arm64":
            return "hardware-mismatch"
        try:
            leases = reservation_leases(root)
            reservations = reservation_totals(leases)
        except ValueError: return "legacy-or-incomplete-hold"
        charged, available, window = basis(root,HOST,sample,reservations,now,leases)
        if idle_recovery or quiet_boot:
            # Only an empty pool may discard the historical CPU burst. Keep
            # the existing conservative memory window and full task costs.
            charged = sample["load1"]
            load_basis = "load1-quiet-boot" if quiet_boot else "load1-idle"
            window = {**window, "cpuBasis": load_basis, "load1": charged}
        if details is not None:
            details.update(evidence(sample,reservations,[*limits,cfg["minFreeGiB"]],window,charged,available))
            if idle_recovery or quiet_boot: details["loadBasis"] = load_basis
        return headroom(0 if quiet_boot else charged,available,sample["freeGiB"],
                        (0,0,reservations[2]),cost,limits[0],limits[1],cfg["minFreeGiB"])
    return "open"


def waiting_line(root, reason, cost, need, sim_kind, defaulted, details):
    """One line for a waiter: the closed gate and the numbers that closed it."""
    sample, reserved = details.get("sample") or {}, details.get("reserved") or (0,0,0)
    limits = details.get("limits") or (None,None,None)
    def show(value): return "unknown" if numeric_metric(value) is None else f"{value:.1f}".removesuffix(".0")
    boot = sim_kind != "none"
    purpose = " for a simulator boot" if boot else ""
    text = "waiting: "+reason
    if reason == "load":
        text += f", needs {show(cost[0])} cores{purpose}, {show(details.get('chargedCores'))} in use, limit {show(limits[0])}"
        if boot and cost[0] <= (limits[0] or 0) and not lease_holds(root):
            text += (f" (an empty host admits a boot when one-minute load is below {SIM_BOOT_POLICY['quietLoad1Below']},"
                     f" now {show(sample.get('load1'))})")
    elif reason == "load5":
        text += f", five-minute load {show(sample.get('load5'))}, limit {show(limits[0])}"
    elif reason == "memory":
        available = details.get("availableBeforeFloorGiB")
        text += (f", needs {show(cost[1])} GiB, {show(sample.get('availableGiB') if available is None else available)}"
                 f" GiB available, floor {show(limits[1])} GiB")
    elif reason == "disk":
        text += (f", needs {show(cost[2])} GiB, {show(sample.get('freeGiB'))} GiB free,"
                 f" {show(reserved[2])} GiB reserved, floor {show(limits[2])} GiB")
    elif reason == "pressure":
        text += f", memory pressure level {show(sample.get('pressure'))}, needs 1"
    elif reason in ("mini2-not-idle","exclusive-mini2-run"):
        if reason == "mini2-not-idle": text += f", needs an empty host{purpose}"
        text += f", {len(lease_holds(root))} leases held, {len(list((root/'mini2-pending').glob('*/pending.json')))} cleanups pending"
    elif reason == "metrics-stale-or-foreign":
        text += f", host sample is {show(details.get('metricsAgeSeconds'))} s old"
    elif reason == "fifo":
        text += f", needs {show(cost[0])} cores{purpose}, an earlier request is first"
    elif reason == "capability":
        text += ", needs "+need
    if boot and defaulted and reason in ("load","load5","mini2-not-idle","fifo"):
        text += "; compile only? use --sim-boot none"
    return text


def queue_rows(root, now):
    """What each live waiter last recorded about its own request, in queue order."""
    rows=[]
    for file in (root/"mini2-waiters").glob("*.json"):
        try:
            ticket=read(file)
            if ticket is None: continue
            for name in ("controller","pid"): os.kill(ticket[name],0)
            rows.append((not ticket.get("priority",False),file.name,
                         dict(project=ticket.get("project"),task=ticket.get("task"),cost=ticket["cost"],
                              waitedSeconds=age(ticket,now),reason=ticket.get("waitReason","not-checked-yet"),
                              detail=ticket.get("waiting"))))
        except ProcessLookupError: continue
        except (ValueError,OSError,KeyError,TypeError):
            rows.append((True,file.name,dict(reason="invalid-waiter")))
    return [row for *_,row in sorted(rows,key=lambda item:item[:2])]


def journal(root, event, holder, detail="", slot=SLOT):
    with (root/"log.tsv").open("a") as file:
        file.write(datetime.datetime.now().strftime("%Y-%m-%d %H:%M")+"\t"+event+"\t"+slot+"\t"+holder+"\t"+detail+"\n")


def live_runs(root, now):
    result = []
    for hold in lease_holds(root):
        try:
            lease = read(hold/"lease.json", {})
            if lease.get("dispatch") != "bound" or not local_alive(lease): continue
            run = dict(slot=hold.name[:-2], runId=lease["runId"], cores=lease["weights"][0],
                       maxBootedSimulators=lease.get("maxBootedSimulators", 0),
                       treeCpuPercent=None, processCount=None, simulatorCount=None, warning=False)
            if lease.get("out") and Path(lease["out"]).is_absolute():
                telemetry = read(Path(lease["out"])/"tree-usage.json", {})
                if (telemetry.get("runId") == run["runId"] and telemetry.get("generation") == lease["generation"]
                        and telemetry.get("cores") == run["cores"]):
                    run["warning"] = telemetry.get("warning") is not None
                    if fresh(telemetry.get("observedAt"), now, 15):
                        for dest, src in (("treeCpuPercent", "cpuPercent"), ("processCount", "processCount"),
                                          ("simulatorCount", "simulatorCount")):
                            run[dest] = numeric_metric(telemetry.get(src))
            result.append(run)
        except (ValueError, OSError, TypeError, KeyError, subprocess.SubprocessError):
            continue
    return result


def status(root, now=None):
    now = time.time() if now is None else now
    try:
        cfg = config(root)
        row = registry_row(root)
        dynamic = dynamic_row(row)
        reason = admission(root, cfg, now, cost=(1,1,8) if dynamic else None)
        if row[2] != "open": reason = "policy"
    except (ValueError, OSError):
        cfg = DEFAULT.copy(); reason = "invalid-config-or-state"; dynamic = False
    def safe(name):
        try: return read(root/name, {})
        except (ValueError, OSError): return {}
    link, facts = (safe("mini2-"+name+".json") for name in ("link", "facts"))
    try: sample = metrics(root,now)
    except (ValueError,OSError): sample = {}
    held = len(lease_holds(root))
    takes = 0
    try:
        for line in (root/"log.tsv").read_text().splitlines():
            fields = line.split("\t")
            if len(fields) >= 3 and fields[1] == "take" and LEASE_ID.fullmatch(fields[2]):
                at = datetime.datetime.strptime(fields[0], "%Y-%m-%d %H:%M").timestamp()
                takes += now-86400 <= at <= now
    except FileNotFoundError: pass
    reservations=pending_status(root,now)
    queued=sum(1 for file in (root/"mini2-waiters").glob("*.json") if file.is_file())
    waiters=queue_rows(root,now)
    small=reason
    # "open" is measured for one core. It must not stand for a refused request.
    if reason == "open" and waiters: reason="queued-"+waiters[0]["reason"]
    return dict(host=HOST, slot=SLOT, pool="mini2", enabled=cfg["enabled"],
                maintenance=cfg["maintenance"] or link.get("maintenance", True),
                link=link.get("link", "UNKNOWN") if fresh(link.get("at"), now, MONITOR_INTERVAL) else "UNKNOWN",
                lastSuccess=link.get("lastSuccess") if iso_timestamp(link.get("lastSuccess")) is not None else None, reason="held" if reason == "open" and held and not dynamic else reason,
                oneCoreReason="held" if small == "open" and held and not dynamic else small,waiters=waiters,
                slots=None if dynamic else 1, dynamic=dynamic, held=held,pending=len(reservations), queued=queued,
                pendingReservations=reservations, currentRuns=live_runs(root,now),
                capacity=capacity(root,cfg,sample,dynamic), takes24h=takes, metricsAge=age(sample,now),
                factsAge=age(facts,now), caps=facts.get("caps", []),
                alert=link.get("alert", "UNCONFIGURED"))


def thresholds(cfg,sample):
    cpu,ram=sample.get("cores"),sample.get("totalGiB")
    if numeric_metric(cpu,True) is None or numeric_metric(ram,True) is None or numeric_metric(cpu+ram,True) is None: return None
    return (cpu if cfg["load5Limit"]=="derived" else cfg["load5Limit"],
            max(4,0.12*ram) if cfg["minAvailableGiB"]=="derived" else cfg["minAvailableGiB"])


def age(value,now):
    at=value.get("at")
    return now-at if iso_timestamp(at) is not None and now>=at else None


def capacity(root,cfg,sample,dynamic):
    try: amounts = reserved(root) if dynamic else (0,0,0)
    except ValueError: amounts = None
    return dict(cores=numeric_metric(sample.get("cores"),True),loadLimit=(thresholds(cfg,sample) or (None,None))[0],memoryFloorGiB=(thresholds(cfg,sample) or (None,None))[1],
                diskFloorGiB=cfg["minFreeGiB"],load5=numeric_metric(sample.get("load5")),load1=numeric_metric(sample.get("load1")),availableGiB=numeric_metric(sample.get("availableGiB")),
                freeGiB=numeric_metric(sample.get("freeGiB")),reserved=amounts,swapGiB=numeric_metric(sample.get("swapGiB")),
                compressorGiB=numeric_metric(sample.get("compressorGiB")),defaultLight=[1,1,8],defaultHeavy=[4,8,16],maxBypass=MAX_BYPASS)


def observe(root, observation, now=None, generation=None):
    """Persist a transition and outbox in the same host transaction."""
    now = time.time() if now is None else now
    with guard(root):
        cfg = config(root)
        if generation is not None and cfg["generation"] != generation:
            return {"link":"UNKNOWN", "reason":"config-changed"}
        state = read(root/"mini2-link.json", {})
        if cfg["maintenance"]:
            state.update(at=now, link="MAINTENANCE", maintenance=True, failures=0, successes=0)
            state.pop("failureSince",None)
            atomic(root/"mini2-link.json", state)
            return state
        up = observation.get("link") == "UP"
        state["successes"] = min(2, state.get("successes", 0)+1) if up else 0
        if up:
            state["failures"]=0; state.pop("failureSince",None)
        else:
            state.setdefault("failureSince",now)
            state["failures"]=2 if now-state["failureSince"] >= 300 and state.get("failures",0) else 1
        state.update(at=now, link="UP" if up else "DOWN", reason=observation.get("reason", "healthy" if up else "ssh-failed"))
        if up: state["lastSuccess"] = now
        state.setdefault("maintenance", True)
        state.setdefault("alert", "READY")
        if state["failures"] >= 2 and not state.get("outage"):
            state["outage"] = str(uuid.uuid4()); state["maintenance"] = True
            state.setdefault("outbox", []).append(dict(id=state["outage"]+":down", tag="mini2-down", reason=state["reason"], at=now))
        if state["successes"] >= 2:
            state["maintenance"] = False
            if state.get("outage"):
                state.setdefault("outbox", []).append(dict(id=state.pop("outage")+":up", tag="mini2-up", reason="two-successes", at=now))
        if state.get("outbox"): state["alert"] = "PENDING"
        atomic(root/"mini2-link.json", state)
        return state


def request_gate(row, required, qualification):
    if qualification: return None
    approved = re.search(r"\bcaps=([a-zA-Z0-9_,.-]+)", row[4])
    if row[2] != "open": return "policy"
    if not set(required) <= set(approved[1].split(",") if approved else []): return "registry-capability"


def queued_admission(root, cfg, now, ticket, qualification=False):
    cost = ticket["cost"]
    return admission(root, cfg, now, cost[2], ticket["need"].split(",") if ticket["need"] else [],
                     qualification, cost=cost, sim_kind=ticket.get("simKind"),
                     isolated_simulators=ticket.get("isolatedSimulators") is True,
                     idle_only=ticket.get("idleOnly") is True)


def acquire(root, args):
    if not args.by or not args.project or not args.task or not args.purpose or not args.pid or args.pid <= 1:
        raise ValueError("mini2 take requires --by --project --task --for --pid")
    for value in (args.by, args.project, args.task, args.purpose):
        if any(c in value for c in "\t\r\n\0"): raise ValueError("invalid hold field")
    declared = weights(args)
    idle_only = getattr(args, "idle_only", False)
    priority = getattr(args, "priority", False)
    cancel_file = getattr(args, "cancel_file", None)
    def check_cancel():
        if cancel_file and Path(cancel_file).exists(): raise ValueError("mini2 admission cancelled")
    if priority and idle_only: raise ValueError("--priority and --idle-only are mutually exclusive")
    setting = getattr(args, "sim_boot", None)
    kind = sim_boot_kind(setting, args.need)
    sim_limit = 1 if SIM_CAP in args.need.split(",") and kind!='none' else 0
    isolated = getattr(args, "isolated_simulators", False)
    if isolated and (not sim_limit or kind != "cold" or idle_only):
        raise ValueError("isolated simulator runs require the simulator capability and a cold boot, without idle-only")
    if isolated:
        # A fresh device has no demonstrated warm/steady budget. Keep the cold
        # boot CPU reservation and simulator memory/disk floors until cleanup.
        declared = (declared[0], max(8, declared[1]), max(16, declared[2]))
    cost = declared
    pid_start = process_start(args.pid)
    if pid_start is None: raise ValueError("holder is dead")
    if not math.isfinite(args.timeout) or args.timeout < 0 or (idle_only and args.timeout != 0):
        raise ValueError("invalid timeout (idle-only requires zero wait)")
    qualification = False
    if args.qualification:
        qualification_file = Path(args.qualification)
        q = read(qualification_file, {})
        qualification = (q.get("task") == args.task == "mini2-enable" and q.get("enabled") is True
                         and q.get("by") == args.by and qualification_file.stat().st_mode & 0o077 == 0
                         and fresh(q.get("at"), time.time(), 7200))
        if not qualification: raise ValueError("qualification is absent or expired")
    sim_default_notice("mini2", setting, args.need)
    queue = root/"mini2-waiters"
    queue.mkdir(parents=True, exist_ok=True)
    ticket = queue/(str(time.time_ns())+"-"+str(uuid.uuid4())+".json")
    deadline = time.monotonic()+args.timeout*60
    atomic(ticket, dict(pid=args.pid, controller=os.getpid(), host=os.uname().nodename, at=time.time(),
                        cost=cost, need=args.need, bypasses=0, project=args.project, task=args.task, simKind=kind, idleOnly=idle_only,
                        isolatedSimulators=isolated, priority=priority))
    required = args.need.split(",") if args.need else []
    refresh_attempted = False
    refresh_error = None
    announced = None
    try:
        while True:
            check_cancel()
            if process_start(args.pid)!=pid_start: raise ValueError("holder exited or changed")
            if not refresh_attempted:
                now=time.time()
                if not request_gate(registry_row(root),required,qualification) and not link_gate(root,config(root),now,qualification):
                    if not metrics_fresh(metrics(root,now),now,MONITOR_INTERVAL):
                        refresh_attempted=True
                        refresh_error=refresh_metrics(root)
            with guard(root):
                check_cancel()
                if process_start(args.pid)!=pid_start: raise ValueError("holder exited or changed")
                if qualification:
                    q=read(Path(args.qualification),{})
                    if q.get("task") != args.task or q.get("by") != args.by or q.get("enabled") is not True or not fresh(q.get("at"),time.time(),7200):
                        raise ValueError("qualification was removed or expired")
                cfg = config(root)
                row = registry_row(root)
                dynamic = dynamic_row(row)
                reap_dead(root)
                if not idle_only:
                    for hold in lease_holds(root):
                        value=read(hold/"lease.json",{})
                        if isinstance(value,dict) and value.get("idleOnly"):
                            (hold/"yield-requested").touch(mode=0o600,exist_ok=True)
                profile=args.profile or ("light" if set(required)<={"cmake-native"} else "heavy")
                details=evidence({})
                now = time.time()
                cores = numeric_metric(metrics(root, now).get("cores"), True)
                boot = sim_boot(kind, cores) if kind != "none" and cores is not None else None
                if isolated and boot is not None:
                    boot["reserveCores"] = min(boot["reserveCores"], SIM_BOOT_POLICY[kind]["admissionCores"])
                cost = declared if boot is None else sim_admission_cost(declared, boot)
                queued = read(ticket)
                if queued["cost"] != list(cost): atomic(ticket, {**queued, "cost": cost})
                reason = request_gate(row, required, qualification) or admission(
                    root, cfg, now, cost[2], required, qualification, cost=cost if dynamic else None,
                    details=details, sim_kind=kind, isolated_simulators=isolated, idle_only=idle_only)
                if reason == "open" and isolated and not dynamic: reason = "dynamic-admission-required"
                stale=reason=="metrics-stale-or-foreign"
                if stale:
                    sample_age=age(details["sample"],time.time())
                    details.update(metricsAgeSeconds=sample_age,metricsRefreshError=refresh_error)
                for file in queue.glob("*.json"):
                    value = read(file)
                    if value is None: continue
                    try: os.kill(value["controller"], 0); os.kill(value["pid"], 0)
                    except ProcessLookupError: file.unlink()
                order = (not priority, ticket)
                waiters = {file: read(file) for file in queue.glob("*.json") if file != ticket}
                def rank(file): return (not waiters[file].get("priority", False), file)
                earlier = sorted((file for file, value in waiters.items() if value is not None and rank(file) < order), key=rank)
                bypass = []
                for file in earlier:
                    older = waiters[file]
                    if not dynamic:
                        reason = "fifo"; break
                    old_cost = older["cost"]
                    old_reason = queued_admission(root, cfg, now, older, qualification)
                    if not smaller_bypass(cost,old_cost,old_reason,older["bypasses"],MAX_BYPASS):
                        reason = "fifo"; break
                    bypass.append((file,older))
                other_waiters=idle_only and any(file != ticket for file in queue.glob("*.json"))
                if other_waiters and reason in ("open","fifo"):
                    reason="mini2-not-idle"
                resource = getattr(args,"resource",None) or SLOT
                if resource != "mini2" and not LEASE_ID.fullmatch(resource): raise ValueError("unknown mini2 resource")
                if resource not in (SLOT,"mini2") and not dynamic: raise ValueError("dynamic admission disabled")
                if resource == "mini2" and dynamic:
                    ordinal=1
                    while (root/"locks"/("mini2-exec-"+str(ordinal)+".d")).exists() or (root/"mini2-pending"/("mini2-exec-"+str(ordinal))).exists(): ordinal+=1
                    resource="mini2-exec-"+str(ordinal)
                elif resource == "mini2": resource=SLOT
                hold = root/"locks"/(resource+".d")
                if (hold.exists() or (root/"mini2-pending"/resource).exists()) and reason == "open": reason = "held-or-pending"
                if stale: reason="metrics-stale-or-foreign"
                decision(root,HOST,args.project,args.task,profile,cost,reason,reason=="open",details)
                if reason == "open":
                    hold.mkdir(parents=True)
                    try:
                        values=dict(by=args.by, project=args.project, task=args.task, pid=args.pid,pid_start=pid_start,
                                    host=os.uname().nodename, start=int(time.time()), profile=profile,
                                    slot=resource,dynamic=dynamic,weights=declared,dispatch="unbound" if getattr(args,"resource",None)=="mini2" else "legacy",
                                    limits=dict(loadLimit=details["limits"][0],memoryFloorGiB=details["limits"][1],diskFloorGiB=cfg["minFreeGiB"]),
                                    generation=str(uuid.uuid4()), remote_host=HOST, remote_cleanup_required="1", purpose=args.purpose)
                        if idle_only: values["idleOnly"] = True
                        if sim_limit: values["maxBootedSimulators"] = sim_limit
                        if isolated: values["isolatedSimulators"] = True
                        # The request answered for its simulator use, so the runner can hold it to that.
                        if kind == "none" and (setting is not None or SIM_CAP in required): values["refuseSimBoot"] = True
                        values["alertOwner"] = cfg["owner"]
                        if boot is not None: values["simBoot"]=boot
                        if details.get("loadBasis"): values["loadBasis"] = details["loadBasis"]
                        atomic(hold/"lease.json", values)
                        (hold/"info").write_text("".join(str(k)+"\t"+str(v)+"\n" for k,v in values.items()))
                        for file,older in bypass:
                            atomic(file,{**older,"bypasses":older["bypasses"]+1})
                        journal(root, "take", args.by, "qualification" if qualification else values["profile"],slot=resource)
                        ticket.unlink(missing_ok=True)
                    except BaseException:
                        shutil.rmtree(hold)
                        raise
                    print(json.dumps(dict(slot=resource, lease=values)))
                    return
                if time.monotonic() >= deadline:
                    ticket.unlink(missing_ok=True)
                    diagnostic=""
                    if stale:
                        seconds=f"{sample_age:.0f}s" if sample_age is not None else "unknown"
                        diagnostic=f" (sample_age={seconds}, refresh_error={refresh_error or 'no-fresh-sample'})"
                    raise ValueError("mini2 admission closed: "+reason+diagnostic)
                line=waiting_line(root,reason,cost,args.need,kind,setting is None,details)
                queued=read(ticket)
                if queued.get("waiting") != line: atomic(ticket,{**queued,"waitReason":reason,"waiting":line})
            if announced != reason:
                announced=reason
                print("mini2: "+line,file=sys.stderr,flush=True)
            if os.environ.get("RES_PLACEMENT_REQUEST"):
                from placement import reconsider
                reconsider()
            time.sleep(1)
    finally:
        ticket.unlink(missing_ok=True)


def measured_build(file):
    evidence = read(file, {})
    if evidence.get("clean") is not True or evidence.get("receipt", {}).get("exit") != 0 or not evidence.get("artifacts"):
        raise ValueError("successful measured build receipt required")
    return evidence


def verify_ios_build(summary, platform, *, unsigned=False):
    evidence = measured_build(summary)
    if evidence.get("host") != HOST:
        raise ValueError("mini2 receipt required")
    root = (summary.parent / "artifacts").resolve()
    for item in evidence["artifacts"]:
        relative = Path(item["path"])
        if relative.name != "Info.plist" or relative.parent.suffix != ".app":
            continue
        if relative.is_absolute() or ".." in relative.parts:
            continue
        artifact = root / relative
        file = artifact.resolve()
        if root not in file.parents or not file.is_file():
            continue
        if unsigned:
            if item.get("unsignedApp") is not True or file != artifact:
                continue
            if any(entry.name.casefold() in {"_codesignature", "embedded.mobileprovision"}
                   for entry in file.parent.rglob("*")):
                continue
        data = file.read_bytes()
        if hashlib.sha256(data).hexdigest() != item["sha256"]:
            continue
        try:
            plist = plistlib.loads(data)
        except (plistlib.InvalidFileException, ExpatError):
            continue
        platforms = plist.get("CFBundleSupportedPlatforms") if isinstance(plist, dict) else None
        if isinstance(platforms, list) and platform in platforms:
            return
    raise ValueError(f"verified {'unsigned ' if unsigned else ''}{platform} app artifact required")


def verify_simulator_build(summary):
    verify_ios_build(summary, "iPhoneSimulator")


def verify_device_build(summary):
    verify_ios_build(summary, "iPhoneOS", unsigned=True)


def main():
    if os.environ.get("RES_PLACEMENT_REQUEST"):
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            signal.signal(sig, lambda n, _: sys.exit(128+n))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("status", "stage", "configure", "cancel-unbound", "take", "wait", "wait-pool", "return", "retain-remote", "release-dead", "holder", "bind", "slot-host", "pool-capacity", "devbox-registry", "pending-candidate", "return-pending", "sim-boot-start", "sim-boot-complete"))
    parser.add_argument("resource", nargs="?")
    for arg in ("by", "project", "task", "profile", "need", "qualification", "receipt", "note", "run-id", "generation"):
        parser.add_argument("--"+arg, default="")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--for", dest="purpose", default="")
    parser.add_argument("--pid", type=int)
    parser.add_argument("--disk-gib", type=float)
    parser.add_argument("--cores", type=float)
    parser.add_argument("--mem-gib", type=float)
    parser.add_argument("--timeout", type=float, default=0)
    parser.add_argument("--sim-boot",choices=("none","warm","cold"))
    parser.add_argument("--ios-receipt", type=Path)
    parser.add_argument("--ios-device-receipt", type=Path)
    parser.add_argument("--enable", action="store_true")
    parser.add_argument("--disable", action="store_true")
    parser.add_argument("--maintenance", choices=("on", "off"))
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--idle-only", action="store_true")
    parser.add_argument("--isolated-simulators", action="store_true")
    parser.add_argument("--cancel-file", help=argparse.SUPPRESS)
    parser.add_argument("--priority", action="store_true", help="rank this queued lease before normal waiters")
    args = parser.parse_args()
    root = root_dir()
    if args.action in ("sim-boot-start","sim-boot-complete"):
        with guard(root):
            lease=stored_lease(root,args.resource)
            if (not lease or lease.get("by")!=args.by or lease.get("generation")!=args.generation
                    or not local_alive(lease) or lease.get("dispatch")!="bound"):
                raise ValueError("simulator phase ownership mismatch")
            if args.action == "sim-boot-complete" and lease.get("isolatedSimulators") is True:
                raise ValueError("isolated cold reservations remain charged through cleanup")
            value=sim_begin(lease) if args.action=="sim-boot-start" else sim_complete(lease,read(Path(args.receipt),{}))
            atomic(root/"locks"/(args.resource+".d")/"lease.json",value)
            print(json.dumps(value));return
    if args.action == "devbox-registry":
        print(json.dumps(json_safe(registry_slots(root)),allow_nan=False))
    elif args.action == "slot-host":
        print(json.dumps(json_safe(resolve(root,args.resource)),allow_nan=False))
    elif args.action in ("status","pool-capacity"):
        value = status(root)
        if args.action == "pool-capacity":
            value["reason"]=value["oneCoreReason"]
            detail=value["capacity"]; remaining=detail["reserved"]
            count=0
            if value["reason"]=="open" and remaining is not None:
                sample = metrics(root,time.time())
                charged, available, _ = basis(root,HOST,sample,remaining,time.time(),reservation_leases(root))
                if not any(remaining) and decaying_load1(sample,detail["loadLimit"]): charged = sample["load1"]
                count=max(0,min(math.floor(detail["loadLimit"]-charged),
                                math.floor(available-detail["memoryFloorGiB"]),
                                math.floor((detail["freeGiB"]-detail["diskFloorGiB"]-remaining[2])/8)))
            value={HOST:dict(claims=count,gate="headroom" if value["reason"]=="open" else value["reason"],**value)}
        if args.json or args.action=="pool-capacity":
            print(json.dumps(json_safe(value),allow_nan=False))
        else:
            rows=value.pop("pendingReservations")
            runs=value.pop("currentRuns")
            waiters=value.pop("waiters")
            live=[]
            for run in runs:
                cpu = "UNKNOWN" if run["treeCpuPercent"] is None else f'{run["treeCpuPercent"]:.0f}%'
                sims = "UNKNOWN" if run["simulatorCount"] is None else f'{run["simulatorCount"]:.0f}'
                live.append(f'{run["slot"]}:{run["runId"][:8]} lease={run["cores"]}c tree={cpu} '
                            f'simulators={sims}/{run["maxBootedSimulators"]}' + (" OVER-LEASE" if run["warning"] else ""))
            print("mini2 "+" ".join(k+"="+str(v) for k,v in value.items()) + (" runs=[" + "; ".join(live) + "]" if live else ""))
            for row in rows:
                print("  mini2 reservation "+" ".join(f"{k}={json.dumps(v)}" for k,v in row.items()))
            for row in waiters:
                print("  mini2 waiter "+" ".join(f"{k}={json.dumps(v)}" for k,v in row.items()))
    elif args.action == "pending-candidate":
        with guard(root):
            if args.pid is not None:
                # The suite reaper may promote only its exact dead runner's
                # lease. This path does not run the fleet-wide monitor sweep.
                if not args.by or args.pid <= 1 or args.resource or args.out is None or not args.out.is_absolute():
                    raise ValueError("exact runner PID, holder and output required")
                slots = {hold.name[:-2] for hold in lease_holds(root)} | {
                    p.name for p in (root/"mini2-pending").glob("*") if LEASE_ID.fullmatch(p.name)}
                matches = [(slot, stored_lease(root,slot)) for slot in slots]
                matches = [(slot,lease) for slot,lease in matches if lease.get("by")==args.by and lease.get("pid")==args.pid]
                if not matches: print("null"); return
                if len(matches) != 1: raise ValueError("ambiguous suite runner lease")
                slot,lease = matches[0]
                if local_alive(lease): raise ValueError("suite runner death is unverified")
                hold = root/"locks"/(slot+".d")
                if lease.get("dispatch") == "unbound" and hold.exists():
                    reap_dead(root, [hold])
                    if hold.exists(): raise ValueError("unbound suite lease return is unverified")
                    print("null"); return
                if (str(args.out) != lease.get("out") or not args.run_id or args.run_id != lease.get("runId")
                        or not args.generation or args.generation != lease.get("generation")):
                    raise ValueError("suite runner receipt identity mismatch")
                if hold.exists(): reap_dead(root, [hold])
                print(json.dumps(pending_candidate(root,slot)))
            elif args.run_id:
                if args.resource or str(uuid.UUID(args.run_id)) != args.run_id: raise ValueError("invalid exact run lookup")
                matches=[]
                for file in (root/"mini2-pending").glob("*/pending.json"):
                    try: candidate=pending_candidate(root,file.parent.name)
                    except (ValueError,OSError): continue
                    if candidate["runId"] == args.run_id: matches.append(candidate)
                if len(matches) != 1: raise ValueError("no unique matching dead dispatched mini2 holder")
                print(json.dumps(matches[0]))
            else:
                print(json.dumps(pending_candidate(root,args.resource)))
    elif args.action in ("stage", "configure"):
        with guard(root):
            cfg=config(root)
            if args.action == "stage":
                file=root/"resources.tsv"
                lines=file.read_text() if file.exists() else ""
                if not any(line.startswith(SLOT+"\t") for line in lines.splitlines()):
                    with file.open("a") as stream: stream.write(ROW)
            else:
                if args.enable and args.disable: raise ValueError("conflicting flags")
                if args.enable:
                    if not args.receipt: raise ValueError("successful measured build receipt required")
                    measured_build(Path(args.receipt))
                    if args.ios_receipt:
                        verify_simulator_build(args.ios_receipt)
                    if args.ios_device_receipt:
                        if lease_holds(root) or pending_cleanup(root) or any((root/"mini2-pending").glob("*/pending.json")):
                            raise ValueError("mini2 slot held")
                        verify_device_build(args.ios_device_receipt)
                    cfg["enabled"]=True
                if args.disable: cfg["enabled"]=False
                if args.maintenance: cfg["maintenance"]=args.maintenance == "on"
                cfg["generation"]+=1
                if args.enable or args.disable:
                    file = root/"resources.tsv"
                    with file.open(newline="") as stream:
                        lines=stream.readlines()
                    matches=[i for i,line in enumerate(lines) if line.startswith(SLOT+"\t")]
                    if len(matches) != 1: raise ValueError("mini2 row missing or duplicate")
                    i=matches[0]; row=lines[i].rstrip("\r\n"); fields=row.split("\t")
                    if fields[1] != "remote" or fields[3] != "-": raise ValueError("invalid mini2 row")
                    fields[2]="open" if args.enable else "never"
                    fields[4]=re.sub(r"\s+caps=[a-zA-Z0-9_,.-]+", "", fields[4])
                    if args.enable:
                        fields[4]+=" caps=cmake-native"
                        if args.ios_receipt: fields[4]+=",xcode-ios-sim-compile"
                        if args.ios_device_receipt: fields[4]+=","+DEVICE_CAP
                    lines[i]="\t".join(fields)+lines[i][len(row):]
                    staged=file.with_name(".mini2-registry-"+str(uuid.uuid4()))
                    with staged.open("x", newline="") as stream:
                        stream.writelines(lines)
                    shutil.copymode(file, staged)
                    os.replace(staged,file)
            atomic(root/"mini2-config.json", cfg)
            print(json.dumps(cfg))
    elif args.action == "cancel-unbound":
        if not args.by or not args.pid: raise ValueError("wrapper identity required")
        with guard(root):
            for hold in lease_holds(root):
                lease=read(hold/"lease.json",{})
                if (lease.get("dispatch")=="unbound" and lease.get("by")==args.by and
                    lease.get("pid")==args.pid and lease.get("host")==os.uname().nodename and
                    lease.get("pid_start")==process_start(args.pid)):
                    shutil.rmtree(hold)
                    completion(root,HOST,hold.name[:-2],lease,True)
                    journal(root,"return",args.by,"never dispatched",slot=hold.name[:-2])
    elif args.action in ("take", "wait", "wait-pool"):
        if args.resource != "mini2" and not LEASE_ID.fullmatch(args.resource or ""): raise ValueError("unknown mini2 resource")
        acquire(root,args)
    elif args.action == "holder":
        resolve(root,args.resource)
        print(json.dumps(stored_lease(root,args.resource)))
    else:
        with guard(root):
            resolve(root,args.resource)
            hold=root/"locks"/(args.resource+".d")
            pending=root/"mini2-pending"/args.resource
            if not hold.exists() and (pending/"hold").exists(): hold=pending/"hold"
            lease=read(hold/"lease.json", {})
            if not lease: raise ValueError("mini2 hold missing")
            if lease.get("by") != args.by: raise ValueError("mini2 hold belongs to another wrapper")
            if args.action == "return-pending":
                pending_candidate(root,args.resource)
            if args.action == "release-dead":
                if lease.get("host") != os.uname().nodename or not args.pid or args.pid <= 1 or args.pid != lease.get("pid"):
                    raise ValueError("exact local holder PID required")
                try:
                    os.kill(args.pid, 0)
                except ProcessLookupError:
                    pass
                else:
                    raise ValueError("holder still alive")
            if args.action == "bind":
                if lease.get("generation") != args.generation or not local_alive(lease): raise ValueError("lease generation or holder mismatch")
                if str(uuid.UUID(args.run_id)) != args.run_id or lease.get("dispatch") not in ("unbound","legacy"): raise ValueError("invalid or repeated dispatch")
                lease.update(dispatch="bound",runId=args.run_id)
                if args.out is not None:
                    if not args.out.is_absolute(): raise ValueError("absolute run output required")
                    lease["out"]=str(args.out)
                atomic(hold/"lease.json",lease)
            elif args.action == "retain-remote":
                atomic(pending/"pending.json", dict(lease=lease, reason=args.note, at=time.time()))
            else:
                receipt=read(Path(args.receipt), {}) if args.receipt else {}
                if receipt.get("generation") != lease["generation"] or receipt.get("clean") is not True:
                    raise ValueError("receipt-matched cleanup required")
                if lease.get("runId") and receipt.get("runId") != lease["runId"]:
                    raise ValueError("cleanup run identity mismatch")
                if args.resource == SLOT: (root/"mini2-cleanup-pending.json").unlink(missing_ok=True)
                (pending/"pending.json").unlink(missing_ok=True)
                shutil.rmtree(hold)
                completion(root,HOST,args.resource,lease,True)
                if pending.exists(): pending.rmdir()
                retry_file(root,args.resource).unlink(missing_ok=True)
                journal(root,args.action,args.by, "pid="+str(args.pid) if args.action=="release-dead" else "",slot=args.resource)
            print(args.action+" "+args.resource)


if __name__ == "__main__":
    try: main()
    except (ValueError, OSError) as error:
        print("mini2: "+str(error), file=sys.stderr); sys.exit(2)
