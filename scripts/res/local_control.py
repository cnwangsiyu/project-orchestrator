"""Measured local compute leases. Migration is independent of mini2."""
import argparse
import ctypes
import datetime
import fcntl
import getpass
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
sys.dont_write_bytecode = True
import time
import uuid

from host_records import decision, evidence, completion, label
from host_samples import shared, basis
from dynamic_capacity import headroom, reservation_totals, smaller_bypass, json_safe, numeric_metric, iso_timestamp
from sim_boot_cost import sim_boot, sim_boot_active, sim_admission_cost, sim_begin, sim_complete, sim_effective_cost, sim_boot_kind, sim_default_notice, SIM_BOOT_POLICY
from mini2_control import atomic, guard, read, root_dir, process_start

ID = re.compile(r"(?:heavy-build(?:-[2-9][0-9]*|-[1-9][0-9]+)?|heavy-lane-[1-9][0-9]*)\Z")
DEFAULTS=dict(LOCAL_LOAD_LIMIT="derived",LOCAL_MIN_AVAILABLE_GIB="derived",LOCAL_HEAVY_CORES="derived",
              LOCAL_HEAVY_GIB="derived",LOCAL_MEDIUM_CORES="derived",LOCAL_MEDIUM_GIB="derived",LOCAL_LIGHT_CORES=1,LOCAL_LIGHT_GIB=2,
              LOCAL_MIN_FREE_GIB=20,LOCAL_MAX_BYPASS=3,
              LOCAL_METRICS_TTL_SECONDS=5)


class LocalConfigError(ValueError):
    pass


class MetricsUnavailable(ValueError):
    pass


def helpers():
    namespace={"__name__":"res_local_helpers"}
    exec(os.environ["RES_MACHINE_SOURCE"],namespace)
    return namespace


def configuration(root):
    helper=helpers()
    file=root/"machine.conf"
    try:
        content=helper["regular_config"](file) if os.path.lexists(file) else "# defaults\n"
        parsed=helper["parse_config"](content)
    except (ValueError,OSError) as error:
        raise LocalConfigError(f"{file}: {error}") from error
    return {**DEFAULTS,**parsed.get("local",{})},parsed


def registry(root):
    file=root/"resources.tsv"
    try: rows=[line.split("\t") for line in file.read_text().splitlines() if line.startswith("heavy-build\t")]
    except (ValueError,OSError) as error: raise LocalConfigError(f"{file}: {error}") from error
    if len(rows)!=1 or len(rows[0])!=5 or rows[0][1]!="slot" or rows[0][3]!="-":
        raise LocalConfigError(f"{file}: invalid heavy-build host row")
    return rows[0]


def holds(root):
    return sorted(p for p in (root/"locks").glob("heavy*.d") if ID.fullmatch(p.name[:-2]))


def info(hold):
    try: return dict(line.rstrip("\n").split("\t",1) for line in (hold/"info").read_text().splitlines() if "\t" in line)
    except FileNotFoundError: return {}


def claims(root):
    result=[]
    for hold in holds(root):
        try: value=read(hold/"lease.json",{})
        except (ValueError,OSError):
            # Do not drop a reservation merely because its metadata is unreadable.
            value={}
        if value.get("ownerId") and value["ownerId"]!=hold.name[:-2]: continue
        result.append((hold,value))
    return result


def activated(root):
    return "dynamic-local" in registry(root)[4].split()


def fixture_file(root,name):
    value=os.environ.get(name)
    if not value: return None
    file=Path(value).resolve()
    live=(Path.home()/".claude/orchestrator/_shared").resolve()
    if root.resolve()==live or root.resolve() not in file.parents: raise ValueError("fixture requires scratch state")
    return file


CPU_MARGIN_CORES = 1
CPU_SAMPLE_SECONDS = 3
CPU_PROBE_TIMEOUT_SECONDS = 8
CPU_STARTUP_SECONDS = 15
REFRESH_TIMEOUT_SECONDS = 2
PROBE_ERRORS = (ValueError,OSError,LookupError,AttributeError,subprocess.SubprocessError,RecursionError)


def probe_remaining(deadline):
    seconds=deadline-time.monotonic()
    if seconds<=0: raise TimeoutError("local probe deadline exceeded")
    return seconds


def cpu_ticks():
    lib=ctypes.CDLL("/usr/lib/libSystem.B.dylib")
    uint=ctypes.c_uint
    lib.mach_host_self.restype=uint
    lib.host_statistics.argtypes=[uint,ctypes.c_int,ctypes.POINTER(uint),ctypes.POINTER(uint)]
    lib.mach_port_deallocate.argtypes=[uint,uint]
    task=uint.in_dll(lib,"mach_task_self_").value
    host=lib.mach_host_self()
    if not host: raise ValueError("native CPU host unavailable")
    # HOST_CPU_LOAD_INFO: cumulative user, system, idle and nice ticks.
    values=(uint*4)(); count=uint(len(values))
    try:
        if lib.host_statistics(host,3,values,ctypes.byref(count)) or count.value!=len(values):
            raise ValueError("native CPU counters unavailable")
        return tuple(values)
    finally:
        lib.mach_port_deallocate(task,host)


def native_cpu_window(seconds,deadline):
    started=time.time()
    previous=cpu_ticks()
    idle=1.0
    for _ in range(seconds):
        if probe_remaining(deadline)<=1: raise TimeoutError("not enough time for a CPU delta")
        time.sleep(1)
        current=cpu_ticks()
        delta=[new-old for old,new in zip(previous,current)]
        total=sum(delta)
        if total<=0 or min(delta)<0: raise ValueError("invalid native CPU delta")
        idle=min(idle,delta[2]/total)
        previous=current
    probe_remaining(deadline)
    return dict(cpuIdleFraction=idle,cpuWindowAt=time.time(),cpuWindowStart=started,cpuWindowSource="mach")


def top_cpu_window(seconds,timeout):
    # Discard Darwin top's cumulative first row; use the following deltas only.
    started=time.time()
    output=subprocess.check_output(["/usr/bin/top","-l",str(seconds+1),"-s","1","-n","0","-stats","pid"],
                                   env={**os.environ,"LC_ALL":"C"},text=True,timeout=timeout)
    ended=time.time()
    idle=[float(v) for v in re.findall(r"(?m)^CPU usage:[^\n]*?([0-9]+(?:\.[0-9]+)?)% idle\b",output)]
    if len(idle)!=seconds+1 or any(not 0<=v<=100 for v in idle) or ended-started<seconds-0.25:
        raise ValueError("invalid CPU idle window")
    return dict(cpuIdleFraction=min(idle[1:])/100,cpuWindowAt=ended,cpuWindowStart=started,cpuWindowSource="top")


def cpu_window(seconds=CPU_SAMPLE_SECONDS,timeout=CPU_PROBE_TIMEOUT_SECONDS):
    deadline=time.monotonic()+timeout
    if timeout<=seconds: raise TimeoutError("not enough time for a CPU window")
    # Native counters avoid top's process-wide scan even with its rows hidden (-n 0).
    try: return native_cpu_window(seconds,deadline)
    except PROBE_ERRORS as native_error:
        try:
            remaining=probe_remaining(deadline)
            if remaining<=seconds: raise TimeoutError("not enough time for top CPU window")
            return top_cpu_window(seconds,remaining)
        except PROBE_ERRORS as top_error:
            raise ValueError(f"native CPU: {probe_error(native_error)}; top CPU: {probe_error(top_error)}") from top_error


def measured(root,parsed,*,deadline=math.inf):
    fixture=fixture_file(root,"RES_TEST_LOCAL_SAMPLE")
    sample=read(fixture,{}) if fixture else {}
    if not isinstance(sample,dict): raise ValueError("invalid sample object")
    cached = shared(root, os.uname().nodename, time.time(), darwin=True)
    if not cached: return sample
    if fixture:
        cpu=dict(cpuIdleFraction=sample.get("cpuIdleFraction"),cpuWindowAt=sample.get("cpuWindowAt",sample.get("at")))
        if "cpuWindowStart" in sample: cpu["cpuWindowStart"]=sample["cpuWindowStart"]
    else: cpu=cpu_window(timeout=min(CPU_PROBE_TIMEOUT_SECONDS,probe_remaining(deadline)))
    # Use the same observation for memory capacity and the sustained-pressure guard.
    memory=helpers()["memory_probe"](str(root),parsed,sampled=cached,prefer_native=True)
    return {**cached,**cpu,"memoryGuardHigh":memory["memory"]=="HIGH"}


def refresh_metrics(root,parsed,cpu=None,*,deadline=math.inf):
    if fixture_file(root,"RES_TEST_LOCAL_SAMPLE"):
        fixture=fixture_file(root,"RES_TEST_LOCAL_REFRESH_SAMPLE")
        if not fixture: raise ValueError("fixture refresh unavailable")
        return read(fixture,{})
    # A single deadline across all subprocesses, with no lease guard held.
    deadline=min(deadline,time.monotonic()+REFRESH_TIMEOUT_SECONDS)
    def remaining(): return probe_remaining(deadline)
    if cpu is None: cpu=cpu_window(seconds=1,timeout=remaining())
    helper=helpers()
    at=time.time()
    hardware=subprocess.check_output(["/usr/sbin/sysctl","-n","hw.physicalcpu","hw.memsize","kern.memorystatus_vm_pressure_level"],text=True,timeout=remaining()).splitlines()
    cores,total,pressure=(int(value) for value in hardware)
    pages,swap=helper["native_memory_readings"]()
    memory=helper["memory_probe"](str(root),parsed,readings=(pages,swap),prefer_native=True)
    size=int(re.search(r"page size of (\d+) bytes",pages).group(1))
    counts={k:int(v) for k,v in re.findall(r"^([^:\n]+):\s*(\d+)\.",pages,re.M)}
    available=size*(counts["Pages free"]+counts["Pages inactive"])/2**30
    level=subprocess.run(["/usr/sbin/sysctl","-n","kern.memorystatus_level"],capture_output=True,text=True,timeout=remaining())
    if level.returncode==0:
        percent=float(level.stdout)
        if not math.isfinite(percent) or not 0<=percent<=100: raise ValueError("invalid available memory")
        available=total/2**30*percent/100
    elif "unknown oid" not in level.stderr.lower(): raise ValueError("available memory unavailable")
    disk=os.statvfs(root)
    sample=dict(at=at,host=os.uname().nodename,cores=cores,totalGiB=total/2**30,load5=os.getloadavg()[1],
                availableGiB=available,pressure=pressure,compressedLogicalGiB=counts["Pages stored in compressor"]*size/2**30,freeGiB=disk.f_bavail*disk.f_frsize/2**30,compressorGiB=counts["Pages occupied by compressor"]*size/2**30,swapGiB=float(re.search(r"used = ([\d.]+)K",swap).group(1))/1024**2,
                memoryGuardHigh=memory["memory"]=="HIGH")
    remaining()
    return {**sample,**cpu}


def cpu_times(sample):
    ended=numeric_metric(sample.get("cpuWindowAt",sample.get("at")))
    started=numeric_metric(sample.get("cpuWindowStart",ended-CPU_SAMPLE_SECONDS if ended is not None else None))
    return started,ended


def metrics_problem(cfg,sample,now):
    if not isinstance(sample,dict) or not sample: return "missing or unreadable sample"
    if sample.get("host")!=os.uname().nodename: return "foreign or missing sample host"
    at=numeric_metric(sample.get("at"))
    ttl=numeric_metric(sample.get("sampleTTL",cfg["LOCAL_METRICS_TTL_SECONDS"]),True)
    if at is None or ttl is None or not 0<=now-at<ttl: return "stale or missing sample timestamp"
    for name in ("cores","totalGiB","load5","availableGiB","pressure","freeGiB","swapGiB","compressorGiB"):
        if numeric_metric(sample.get(name),name in ("cores","totalGiB")) is None: return "invalid-metrics field "+name
    fraction=numeric_metric(sample.get("cpuIdleFraction"))
    started,ended=cpu_times(sample)
    if (fraction is None or fraction>1 or started is None or ended is None or
            started>=ended or not 0<=now-ended<cfg["LOCAL_METRICS_TTL_SECONDS"]):
        return "stale or missing CPU idle window"


def probe_error(error):
    if isinstance(error,(TimeoutError,subprocess.TimeoutExpired)): return "probe timed out"
    if isinstance(error,subprocess.CalledProcessError): return f"probe exited {error.returncode}"
    if isinstance(error,LookupError): return "incomplete probe fields"
    if isinstance(error,AttributeError): return "unreadable probe fields"
    return str(error)


def sample_with_refresh(root,cfg,parsed,problem=None,*,deadline=math.inf):
    if problem is None:
        try:
            probe_remaining(deadline)
            sample=measured(root,parsed,deadline=deadline)
            probe_remaining(deadline)
            problem=metrics_problem(cfg,sample,time.time())
            if problem is None: return sample
        except PROBE_ERRORS as error: problem=probe_error(error)
    try:
        probe_remaining(deadline)
        sample=refresh_metrics(root,parsed,deadline=deadline)
        probe_remaining(deadline)
        retry_problem=metrics_problem(cfg,sample,time.time())
        if retry_problem is None: return sample
    except PROBE_ERRORS as error: retry_problem=probe_error(error)
    raise MetricsUnavailable(f"{problem}; refresh: {retry_problem}")


def limits(cfg,sample):
    value=lambda name,default: default if cfg[name]=="derived" else cfg[name]
    return (value("LOCAL_LOAD_LIMIT",sample["cores"]),value("LOCAL_MIN_AVAILABLE_GIB",max(4,0.12*sample["totalGiB"])))


def profile_for(args):
    return args.profile or ("light" if args.resource=="local-light" else "heavy")


def cost_for(args,cfg,sample):
    profile=profile_for(args)
    if profile not in ("heavy","medium","light"): raise ValueError("invalid profile")
    cpu=cfg["LOCAL_"+profile.upper()+"_CORES"]
    mem=cfg["LOCAL_"+profile.upper()+"_GIB"]
    if cpu=="derived": cpu=max(1,math.ceil(sample["cores"]/(4 if profile=="heavy" else 8)))
    if mem=="derived": mem=max(2,math.ceil(sample["totalGiB"]/(8 if profile=="heavy" else 16)))
    disk={"heavy":16,"medium":8,"light":2}[profile] if args.disk_gib is None else args.disk_gib
    cost=[cpu if args.cores is None else args.cores,mem if args.mem_gib is None else args.mem_gib,disk]
    if any(type(v) not in (int,float) or not math.isfinite(v) or v<0 for v in cost) or any(v<0.25 for v in cost[:2]): raise ValueError("invalid claim weight")
    return profile,cost


def gate(root,cfg,sample,cost,details=None,*,now=None):
    if now is None: now=time.time()
    if problem:=metrics_problem(cfg,sample,now): raise MetricsUnavailable(problem)
    row=registry(root)
    held=claims(root)
    leases=[lease for _,lease in held]
    if details is not None:
        details.update(evidence(sample),
                       holders=[holder_details(hold,lease) for hold,lease in held],
                       cpu=dict(idleCores=round(sample["cpuIdleFraction"]*sample["cores"],3),
                                neededCores=cost[0],marginCores=CPU_MARGIN_CORES))
    try:
        amounts=reservation_totals(leases)
        if any(sim_boot_active(lease,now) for lease in leases): return "simulator-boot-exclusive"
    except ValueError: return "legacy-or-incomplete-hold"
    load,floor=limits(cfg,sample)
    _, available, window = basis(root,sample["host"],sample,amounts,now,leases)
    started,_=cpu_times(sample)
    # Don't count established activity twice, but charge unbound/new reservations
    # which the measured window may not yet reflect. Keep the full declared cap.
    unseen=sum(sim_effective_cost(lease,now)[0] for lease in leases if lease.get("dispatch")=="unbound"
               or (start:=numeric_metric(lease.get("start"),True)) is None or start>=started-CPU_STARTUP_SECONDS)
    idle=sample["cpuIdleFraction"]*sample["cores"]
    cpu_budget=max(0,min(load-amounts[0],idle-CPU_MARGIN_CORES-unseen))
    busy=load-cpu_budget
    cpu=dict(idleCores=round(idle,3),neededCores=cost[0],marginCores=CPU_MARGIN_CORES,
             unseenCores=unseen,reservedCores=amounts[0],availableCores=cpu_budget,
             admittedBuilds=sum(lease.get("build") is True for lease in leases))
    if details is not None:
        details.update(evidence(sample,amounts,[load,floor,cfg["LOCAL_MIN_FREE_GIB"]],
                                {**window,"cpuBasis":"short-idle"},busy,available),cpu=cpu)
    if sample.get("memoryGuardHigh"): return "memory-guard-high"
    if sample["pressure"]!=1: return "pressure"
    if row[2]!="open": return "policy"
    if "dynamic-local" not in row[4].split(): return "dynamic-leases-draining"
    return headroom(busy,available,sample["freeGiB"],(0,0,amounts[2]),cost,load,floor,cfg["LOCAL_MIN_FREE_GIB"])


def holder_details(hold,lease):
    weights=lease.get("weights")
    return dict(id=hold.name[:-2],by=label(lease.get("by")),
                cores=numeric_metric(weights[0]) if isinstance(weights,list) and weights else None)


def cpu_summary(details):
    if not (cpu:=details.get("cpu")): return ""
    summary=("idle_cores={idleCores:g} requested_cores={neededCores:g} margin_cores={marginCores:g}").format(**cpu)
    if "availableCores" in cpu:
        summary+=(" available_cores={availableCores:.3f} reserved_cores={reservedCores:g}"
                  " starting_cores={unseenCores:g} admitted_builds={admittedBuilds}").format(**cpu)
    return " ("+summary+" holders="+json.dumps(json_safe(details.get("holders",[])),separators=(",",":"))+")"


def boot_blockers(root,now):
    """Name each lease whose simulator boot closes this host, and what ends that."""
    rows=[]
    for hold,lease in claims(root):
        try: active=sim_boot_active(lease,now)
        except ValueError: continue
        if not active: continue
        boot=lease["simBoot"]
        started=boot["startedAt"]
        phase="not started" if started is None else f"started {now-started:.0f} s ago"
        steps=["it runs res sim-boot-start"] if started is None else []
        steps.append("it runs res sim-boot-complete" if boot["kind"]=="cold" else
                     f"{SIM_BOOT_POLICY['warm']['seconds']} s have passed since the start")
        rows.append(f"{hold.name[:-2]} (by {label(lease.get('by'))}) holds a {boot['kind']} simulator boot, {phase};"
                    f" the host stays exclusive until {' and '.join(steps)}, or it returns the lease")
    return "".join("; "+row for row in rows)


def log(root,event,id,by,detail=""):
    with (root/"log.tsv").open("a") as file:
        file.write(datetime.datetime.now().strftime("%Y-%m-%d %H:%M")+"\t"+event+"\t"+id+"\t"+by+"\t"+detail+"\n")


def journal_holder(lease):
    project=lease.get("project")
    return lease["by"]+(" ("+project+("/"+lease["task"] if lease.get("task") else "")+")" if project else "")


def remove_claim(root,hold,lease):
    lane=lease.get("lane")
    if lane:
        other=root/"locks"/(lane+".d")
        sibling=read(other/"lease.json",{})
        if sibling.get("generation")!=lease["generation"]: raise ValueError("lane ownership changed")
        shutil.rmtree(other)
    shutil.rmtree(hold)
    completion(root,os.uname().nodename,hold.name[:-2],lease,True)
    log(root,"return",hold.name[:-2],journal_holder(lease))


def reclaim_incomplete_lane(root,hold,args):
    if not args.by or not args.note: raise ValueError("incomplete lane reclaim needs --by and --note")
    if hold.is_symlink() or not hold.is_dir() or any(os.path.lexists(path) for path in (hold/"lease.json",hold/"info")):
        raise ValueError("not an unpublished local lane hold")
    if any(lease.get("lane")==args.resource for _,lease in claims(root)):
        raise ValueError("incomplete local lane belongs to a build pair")
    shutil.rmtree(hold)
    log(root,"reclaim",args.resource,args.by,"incomplete lane hold: "+args.note)
    print("returned "+args.resource)


def reap(root):
    namespace={"__name__":"res_local_build_probe"}
    exec(os.environ["RES_BUILD_PROCESS_SOURCE"],namespace)
    for hold,lease in claims(root):
        if not lease or lease.get("host")!=os.uname().nodename: continue
        if process_start(lease["pid"])==lease.get("pid_start"): continue
        safe=lease.get("controlled") and lease.get("dispatch")=="unbound"
        if not safe:
            count,_=namespace["probe"](info(hold))
            safe=count==0 and bool(json.loads(info(hold).get("checkout_paths","[]")))
        if safe: remove_claim(root,hold,lease)
        elif not lease.get("pending"):
            atomic(hold/"lease.json",{**lease,"pending":True})


def checkout_identity(args):
    if args.checkout:
        file=Path(args.checkout).resolve()
        if not file.is_dir(): raise ValueError("checkout missing")
        return str(file)
    current=Path.cwd().resolve()
    for parent in (current,*current.parents):
        if (parent/".git").exists(): return str(parent)
    return "project:"+args.project


def free_id(root,kind,pin=None):
    if pin:
        return pin if not (root/"locks"/(pin+".d")).exists() else None
    number=1
    while True:
        id=("heavy-build" if number==1 else "heavy-build-"+str(number)) if kind=="build" else "heavy-lane-"+str(number)
        if not (root/"locks"/(id+".d")).exists(): return id
        number+=1


def acquire(root,args):
    if not args.by or not args.project or not args.purpose or not args.pid or args.pid<=1: raise ValueError("claim requires --by --project --for --pid")
    for text in (args.by,args.project,args.task,args.purpose):
        if any(c in text for c in "\t\r\n\0"): raise ValueError("invalid claim field")
    born=process_start(args.pid)
    if born is None: raise ValueError("holder is dead")
    if not math.isfinite(args.timeout) or args.timeout<0: raise ValueError("invalid timeout")
    if not args.profile and args.resource!="local-light" and all(v is None for v in (args.cores,args.mem_gib,args.disk_gib)):
        print(f"res local: undeclared claim cost: {args.action} by={args.by} project={args.project} task={args.task or '-'}; using heavy",
              file=sys.stderr)
    sim_default_notice("res local",getattr(args,"sim_boot",None),args.need)
    build=args.action in ("take-build","wait-build") or args.resource.startswith("heavy-build")
    checkout=checkout_identity(args)
    queue=root/"local-waiters"; queue.mkdir(parents=True,exist_ok=True)
    ticket=None
    hinted=False
    announced=None
    deadline=time.monotonic()+args.timeout*60
    # A zero-time take still gets one bounded measurement and refresh, but no backoff.
    probe_deadline=deadline if args.timeout else math.inf
    guard_problem=None
    metrics_error=first_metrics_error=None
    metrics_attempts=0
    placed=bool(os.environ.get("RES_PLACEMENT_REQUEST"))
    try:
        while True:
            if metrics_error is not None:
                if not args.timeout: raise metrics_error
                metrics_attempts+=1
                if first_metrics_error is None: first_metrics_error=str(metrics_error)
                if placed and metrics_attempts==1 and time.monotonic()<deadline:
                    from placement import reconsider
                    reconsider(deadline=min(deadline,time.monotonic()+1))
                remaining=deadline-time.monotonic()
                if remaining>0:
                    if process_start(args.pid)!=born: raise ValueError("holder exited or changed")
                    time.sleep(min(max(0,deadline-time.monotonic()),0.25*2**min(metrics_attempts-1,3)))
                if time.monotonic()>=deadline:
                    detail=str(metrics_error)
                    if first_metrics_error!=detail: detail=f"{first_metrics_error}; last attempt: {detail}"
                    raise MetricsUnavailable(f"wait budget exhausted after {metrics_attempts} failed metrics attempt(s): {detail}") from metrics_error
                metrics_error=guard_problem=None
            cfg,parsed=configuration(root)
            registry(root)
            try: sample=sample_with_refresh(root,cfg,parsed,guard_problem,deadline=probe_deadline)
            except MetricsUnavailable as error:
                metrics_error=error
                continue
            profile,cost=cost_for(args,cfg,sample)
            declared=cost
            kind=sim_boot_kind(getattr(args,"sim_boot",None),args.need)
            boot=None if kind=="none" else sim_boot(kind,sample["cores"])
            if boot is not None: cost=sim_admission_cost(declared,boot)
            with guard(root,"local-capacity.guard"):
                if process_start(args.pid)!=born: raise ValueError("holder exited or changed")
                reap(root)
                details={}
                now=time.time()
                try: reason=gate(root,cfg,sample,cost,details,now=now)
                except MetricsUnavailable as error:
                    if guard_problem is not None: metrics_error=MetricsUnavailable(f"{guard_problem}; refresh: {error}")
                    else: guard_problem=str(error)
                    continue
                guard_problem=first_metrics_error=None
                metrics_attempts=0
                if time.monotonic()>=probe_deadline: raise ValueError("local admission busy: wait budget exhausted")
                if boot is not None and claims(root): reason="simulator-boot-exclusive"
                # Publish and price a ticket in the same transaction.
                if ticket is None:
                    ticket=queue/(str(time.time_ns())+"-"+str(uuid.uuid4())+".json")
                    atomic(ticket,dict(pid=args.pid,controller=os.getpid(),cost=cost,bypasses=0))
                if context := os.environ.get("RES_PLACEMENT_REQUEST"):
                    from placement import constraint, tags
                    fields=tags(registry(root)[4])
                    fields.setdefault("os",sys.platform)
                    fields.setdefault("arch",os.uname().machine)
                    reason=constraint(argparse.Namespace(**json.loads(context)),"main",fields) or reason
                own_ticket=read(ticket,{})
                atomic(ticket,{**own_ticket,"cost":cost})
                for file in queue.glob("*.json"):
                    waiter=read(file)
                    if waiter is None: continue
                    try: os.kill(waiter["controller"],0); os.kill(waiter["pid"],0)
                    except ProcessLookupError: file.unlink()
                bypass=[]
                for file in sorted(p for p in queue.glob("*.json") if p<ticket):
                    older=read(file)
                    if older is None: continue
                    if older["cost"] is None or not smaller_bypass(cost,older["cost"],gate(root,cfg,sample,older["cost"],now=now),older["bypasses"],cfg["LOCAL_MAX_BYPASS"]): reason="fifo"; break
                    bypass.append((file,older))
                own=[(hold,lease) for hold,lease in claims(root) if lease.get("by")==args.by and lease.get("pid")==args.pid]
                if own:
                    hold,lease=own[0]
                    requested=args.lane or (args.resource if args.resource.startswith("heavy-lane-") else None)
                    assigned=lease.get("lane") or hold.name[:-2]
                    if not build and (not requested or requested==assigned): print("lane="+assigned); return
                    raise ValueError("wrapper already holds a compute lease")
                if build and any(lease.get("checkout")==checkout or not lease.get("checkout") for _,lease in claims(root) if lease.get("build")):
                    reason="checkout-held"
                pin=args.resource if ID.fullmatch(args.resource) else None
                build_id=free_id(root,"build",pin if build else None) if build else None
                lane_pin=args.lane or (pin if not build else ("heavy-lane-"+("1" if pin=="heavy-build" else pin.removeprefix("heavy-build-")) if pin else None))
                lane_id=free_id(root,"lane",lane_pin)
                if lane_id is None or build and build_id is None: reason="held"
                decision(root,os.uname().nodename,args.project,args.task,profile,cost,reason,reason=="open",details)
                if reason=="open":
                    owner=build_id or lane_id
                    created=[]
                    try:
                        generation=str(uuid.uuid4())
                        lease=dict(by=args.by,project=args.project,task=args.task,purpose=args.purpose,pid=args.pid,pid_start=born,
                                   host=os.uname().nodename,start=time.time(),generation=generation,runId=generation,ownerId=owner,
                                   weights=declared,profile=profile,
                                   build=build,checkout=checkout,lane=lane_id if build else None,controlled=args.wrapper,dispatch="unbound" if args.wrapper else "manual")
                        if boot is not None: lease["simBoot"]=boot
                        for id in ([build_id,lane_id] if build else [lane_id]):
                            hold=root/"locks"/(id+".d"); hold.mkdir(parents=True); created.append(hold)
                            atomic(hold/"lease.json",lease)
                            values={**lease,"checkouts":json.dumps([checkout]) if checkout else "[]","checkout_paths":json.dumps([checkout]) if checkout and not checkout.startswith("project:") else "[]"}
                            if os.environ.get("RES_TEST_LOCAL_FAIL_AFTER_HOLD")=="1" and fixture_file(root,"RES_TEST_LOCAL_SAMPLE"): raise ValueError("injected publication failure")
                            (hold/"info").write_text("".join(str(k)+"\t"+str(v)+"\n" for k,v in values.items()))
                        for file,older in bypass: atomic(file,{**older,"bypasses":older["bypasses"]+1})
                        atomic(root/"local-metrics.json",sample)
                        reason = re.fullmatch(r"full-package build (needs=(?:signing|device|private-inputs|simulator-gui))", args.purpose)
                        log(root,"take",owner,journal_holder(lease),"profile="+profile+(" "+reason[1] if reason else ""))
                        ticket.unlink(missing_ok=True)
                    except BaseException:
                        for hold in reversed(created): shutil.rmtree(hold)
                        raise
                    if build: print("build-id="+owner+"\nbuild-lane="+lane_id)
                    elif args.action=="wait-pool": print("slot="+lane_id)
                    else: print("lane="+lane_id)
                    return
                blockers=boot_blockers(root,now) if reason=="simulator-boot-exclusive" else ""
                if time.monotonic()>=deadline:
                    raise ValueError("local admission busy: "+reason+cpu_summary(details)+blockers)
            if announced!=reason:
                announced=reason
                print("res local: waiting: "+reason+cpu_summary(details)+blockers,file=sys.stderr,flush=True)
            if not hinted and args.action in ("wait-lane","wait-build"):
                hinted=True
                from placement import local_hint
                local_hint(root,args.need,profile,args.project,args.cores,args.mem_gib,args.disk_gib,deadline=deadline,sim_boot=getattr(args,"sim_boot",None))
            if placed and time.monotonic()<deadline:
                from placement import reconsider
                reconsider(deadline=deadline)
            time.sleep(min(1,max(0,deadline-time.monotonic())))
            if time.monotonic()>=deadline:
                raise ValueError("local admission busy: "+reason+cpu_summary(details))
    except MetricsUnavailable as error:
        decision(root,os.uname().nodename,args.project,args.task,profile_for(args),None,
                 "METRICS_UNAVAILABLE",False,{**evidence({}),"metricsReason":str(error)})
        if placed and not args.timeout:
            from placement import reconsider
            reconsider()
        raise
    finally:
        if ticket is not None: ticket.unlink(missing_ok=True)


def resolve(root,id):
    if not ID.fullmatch(id): raise ValueError("unknown local lease")
    registered=id in {line.split("\t")[0] for line in (root/"resources.tsv").read_text().splitlines()}
    dynamic=activated(root)
    if not (registered or dynamic or (root/"locks"/(id+".d")).exists()): raise ValueError("unknown local lease")
    sample=read(root/"local-metrics.json",{})
    lease=read(root/"locks"/(id+".d")/"lease.json",{})
    user=getpass.getuser(); host=os.uname().nodename
    return dict(slot=id,kind="slot",policy=registry(root)[2],host=host,user=user,target=user+"@"+host,
                root=lease.get("checkout"),cores=numeric_metric(sample.get("cores"),True),memGiB=numeric_metric(sample.get("totalGiB"),True),
                factsAt=iso_timestamp(sample.get("at")),
                caps=["local-build"],dynamic=dynamic,resolverOnly=not dynamic and not registered,
                category=lease.get("profile","heavy").upper())


def registry_slots(root):
    ids={p.name[:-2] for p in holds(root)}
    return [resolve(root,id) for id in sorted(ids)]


def status_rows(root,resource):
    if resource!="local" and not ID.fullmatch(resource): raise ValueError("unknown local lease")
    print("\nDynamic local claims:")
    found=False
    policy=registry(root)[2]
    for hold in holds(root):
        id=hold.name[:-2]
        if resource not in ("local",id): continue
        try: lease=read(hold/"lease.json",{})
        except (OSError,ValueError): lease={}
        owner=lease.get("ownerId")
        if not isinstance(owner,str) or not ID.fullmatch(owner): owner=None
        if resource=="local" and owner and owner!=id and (hold.parent/(owner+".d")).is_dir(): continue
        try: metadata=info(hold)
        except OSError: metadata={}
        if not lease and not metadata and not hold.exists(): continue
        by=lease.get("by") or metadata.get("by") or "?"
        project=lease.get("project") or metadata.get("project") or "?"
        task=lease.get("task") or metadata.get("task")
        holder=by+" ("+project+("/"+task if task else "")+")"
        pid=lease.get("pid")
        pending=lease.get("pending") or not (lease or metadata)
        if not pending and lease.get("host")==os.uname().nodename and type(pid) is int and pid>1:
            try: pending=process_start(pid)!=lease.get("pid_start")
            except (OSError,ValueError,subprocess.SubprocessError): pending=True
        if pending: holder="PENDING "+holder
        since=metadata.get("since","?")
        start=numeric_metric(lease.get("start"))
        if start is not None:
            try: since=datetime.datetime.fromtimestamp(start).strftime("%Y-%m-%d %H:%M")
            except (ValueError,OverflowError,OSError): pass
        profile=lease.get("profile") or "legacy/unknown"
        weights=lease.get("weights")
        cpu,mem=weights[:2] if isinstance(weights,list) and len(weights)==3 else ("?","?")
        pair=" lane="+lease["lane"] if lease.get("lane") and lease["lane"]!=id else ""
        if owner and owner!=id: pair=" build="+owner
        print(f"{id:<16} {'slot':<9} {policy:<9} {'-':<12} {holder:<34} {since} → ? · profile={profile} cores={cpu} mem_gib={mem}{pair}")
        found=True
    if not found: print("  No active local claims." if resource=="local" else f"  No active claim for {resource}.")


def report(root,args):
    cfg,parsed=configuration(root)
    registry(root)
    sample=sample_with_refresh(root,cfg,parsed)
    _,cost=cost_for(args,cfg,sample)
    details={}
    reason=gate(root,cfg,sample,cost,details)
    amounts=details.get("reserved")
    if amounts is None:
        try: amounts=reservation_totals([lease for _,lease in claims(root)])
        except ValueError: pass
    load,floor=limits(cfg,sample)
    cpu=details.get("cpu")
    available=details.get("availableBeforeFloorGiB")
    count=0 if reason!="open" else max(0,min(math.floor(cpu["availableCores"]/cost[0]),math.floor((available-floor)/cost[1]),(math.floor((sample["freeGiB"]-cfg["LOCAL_MIN_FREE_GIB"]-amounts[2])/cost[2]) if cost[2] else math.inf)))
    value=dict(claims=count,gate="headroom" if reason=="open" else reason,
                                   cores=numeric_metric(sample["cores"],True),memGiB=numeric_metric(sample["totalGiB"],True),loadLimit=load,memoryFloorGiB=floor,
                                   load5=numeric_metric(sample.get("load5")),availableGiB=numeric_metric(sample.get("availableGiB")),pressure=numeric_metric(sample.get("pressure")),freeGiB=numeric_metric(sample.get("freeGiB")),diskFloorGiB=cfg["LOCAL_MIN_FREE_GIB"],
                                   reserved=amounts,cpu=cpu,held=len(details["holders"]),dynamic=activated(root))
    # A single-resource status must not name holders of other resources.
    if args.action!="status" or args.resource=="local": value["holders"]=details["holders"]
    return {os.uname().nodename:value}


def main():
    for sig in (signal.SIGTERM,signal.SIGHUP,signal.SIGINT): signal.signal(sig,lambda *_: (_ for _ in ()).throw(SystemExit(143)))
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action")
    parser.add_argument("resource",nargs="?",default="")
    for name in ("by","project","task","profile","checkout","lane","note","need","until","generation","receipt"):
        parser.add_argument("--"+name,default="")
    parser.add_argument("--for",dest="purpose",default="")
    parser.add_argument("--pid",type=int)
    parser.add_argument("--workload-pid",type=int)
    parser.add_argument("--timeout",type=float,default=0)
    parser.add_argument("--cores",type=float)
    parser.add_argument("--mem-gib",type=float)
    parser.add_argument("--disk-gib",type=float)
    parser.add_argument("--sim-boot",choices=("none","warm","cold"))
    parser.add_argument("--wrapper",action="store_true")
    parser.add_argument("--force",action="store_true")
    parser.add_argument("--json",action="store_true")
    # Compatibility only: the dynamic heavy-check always reports its own gate.
    parser.add_argument("--memory-details",action="store_true",help=argparse.SUPPRESS)
    parser.add_argument("--admission",choices=("lane","build","build-concurrent"),help=argparse.SUPPRESS)
    parser.add_argument("--load-override",action="store_true",help=argparse.SUPPRESS)
    args=parser.parse_args(); root=root_dir()
    if args.action in ("sim-boot-start","sim-boot-complete"):
        with guard(root,"local-capacity.guard"):
            hold=root/"locks"/(args.resource+".d");lease=read(hold/"lease.json",{})
            if (not lease or lease.get("by")!=args.by or lease.get("generation")!=args.generation
                    or process_start(lease["pid"])!=lease["pid_start"]):
                raise ValueError("simulator phase ownership mismatch")
            value=sim_begin(lease) if args.action=="sim-boot-start" else sim_complete(lease,read(Path(args.receipt),{}))
            for target in [lease["ownerId"],*([lease["lane"]] if lease.get("lane") else [])]:
                atomic(root/"locks"/(target+".d")/"lease.json",value)
            print(json.dumps(value));return
    if args.action=="enabled":
        text=(root/"resources.tsv").read_text() if (root/"resources.tsv").exists() else ""
        enabled=any(line.startswith("heavy-build\t") and "dynamic-local" in line.split() for line in text.splitlines()) or any(lease.get("ownerId") for _,lease in claims(root))
        sys.exit(0 if enabled else 1)
    elif args.action=="has-owned":
        sys.exit(0 if any(lease.get("by")==args.by and (args.pid is None or lease.get("pid")==args.pid) for _,lease in claims(root)) else 1)
    elif args.action=="slot-host": print(json.dumps(json_safe(resolve(root,args.resource)),allow_nan=False))
    elif args.action=="devbox-registry": print(json.dumps(json_safe(registry_slots(root)),allow_nan=False))
    elif args.action in ("status","pool-capacity","heavy-check"):
        try: value=report(root,args)
        except (LocalConfigError,MetricsUnavailable) as error:
            value={os.uname().nodename:dict(claims=0,gate=failure_gate(error),reason=str(error))}
        if args.action=="heavy-check":
            detail=value[os.uname().nodename]
            opened=detail["gate"]=="headroom" and detail["claims"]>0
            print("dynamic_gate="+("OPEN" if opened else "CLOSED")+" dynamic_reason="+detail["gate"]+
                  " dynamic_claims="+str(detail["claims"])+" dynamic_reserved="+json.dumps(json_safe(detail.get("reserved")),separators=(",",":"))+
                  " dynamic_memory_floor_gib="+str(detail.get("memoryFloorGiB"))+
                  " dynamic_load5="+str(detail.get("load5"))+" dynamic_available_gib="+str(detail.get("availableGiB"))+
                  " dynamic_pressure_level="+str(detail.get("pressure"))+cpu_summary(detail))
            if "reason" in detail: print("res local: "+detail["gate"]+": "+detail["reason"],file=sys.stderr)
            sys.exit(0 if opened else 5)
        if args.action=="status" and not args.json:
            try: status_rows(root,args.resource)
            except LocalConfigError: pass  # The capacity record already identifies the invalid file.
            print("\nLocal capacity: "+json.dumps(json_safe(value),allow_nan=False))
        else: print(json.dumps(json_safe(value),allow_nan=False))
    elif args.action in ("take-build","wait-build","wait-lane","wait-pool","take","wait"):
        if args.lane and not re.fullmatch(r"heavy-lane-[1-9][0-9]*",args.lane): raise ValueError("invalid pinned lane")
        if args.action in ("take-build","wait-build") or args.resource.startswith("heavy-build"):
            state=root/"kit-suites"
            state.mkdir(mode=0o700,parents=True,exist_ok=True)
            if state.is_symlink(): raise ValueError("kit-suites must not be a symlink")
            # Suites take an exclusive lock only while choosing a free slot.
            # A build can register before sampling without disturbing active suites.
            with os.fdopen(os.open(state/"builds-waiting.lock",os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600),"r+b") as waiting:
                fcntl.flock(waiting,fcntl.LOCK_SH)
                acquire(root,args)
        else: acquire(root,args)
    elif args.action in ("return-build","return","bind","holder"):
        with guard(root,"local-capacity.guard"):
            if args.action=="return-build":
                owned=[(hold,lease) for hold,lease in claims(root) if lease.get("by")==args.by and (args.pid is None or lease.get("pid")==args.pid)]
                if args.pid is None and len(owned)>1: raise ValueError("multiple wrappers share this holder; supply --pid")
                for hold,lease in owned: remove_claim(root,hold,lease)
            else:
                if not ID.fullmatch(args.resource): raise ValueError("unknown local lease")
                hold=root/"locks"/(args.resource+".d"); lease=read(hold/"lease.json",{})
                if not lease and args.action=="return" and args.force and args.resource.startswith("heavy-lane-") and activated(root):
                    reclaim_incomplete_lane(root,hold,args); return
                if not lease: raise ValueError("local hold missing")
                if args.action=="holder": print(json.dumps(lease)); return
                if lease.get("by")!=args.by: raise ValueError("local hold owned by another wrapper")
                owner=root/"locks"/(lease["ownerId"]+".d")
                if args.action=="bind":
                    if not lease.get("controlled") or lease.get("dispatch")!="unbound" or process_start(lease["pid"])!=lease["pid_start"]: raise ValueError("dispatch identity mismatch")
                    # --workload-pid remains accepted for existing wrappers;
                    # binding controls reclamation, never reservation discounts.
                    atomic(owner/"lease.json",{**lease,"dispatch":"bound"})
                elif hold==owner: remove_claim(root,hold,lease)
                else:
                    canonical=read(owner/"lease.json",{})
                    if canonical.get("generation")!=lease["generation"]: raise ValueError("local generation mismatch")
                    atomic(owner/"lease.json",{**canonical,"lane":None}); shutil.rmtree(hold)
    else: raise ValueError("unsupported local action")


def failure_gate(error):
    return "invalid-config" if isinstance(error,LocalConfigError) else "METRICS_UNAVAILABLE"


if __name__=="__main__":
    try: main()
    except (LocalConfigError,MetricsUnavailable) as error:
        print("res local: "+failure_gate(error)+": "+str(error),file=sys.stderr); sys.exit(2)
    except (ValueError,OSError,subprocess.SubprocessError) as error:
        print("res local: "+str(error),file=sys.stderr); sys.exit(2)
