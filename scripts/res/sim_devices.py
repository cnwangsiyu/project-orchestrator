"""Retained kit simulators. All state belongs to a host/project device set."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import subprocess
import sys
import time
import uuid

if "SIM_BOOT_POLICY" not in globals():
    SIM_BOOT_POLICY = json.loads(Path(__file__).with_name("simulator-costs.json").read_text())


def sim_root():
    return Path(pwd.getpwuid(os.getuid()).pw_dir)/"Library/Developer/CoreSimulator/KitSimulators.noindex"


def project_directory(project, root=None):
    if not isinstance(project, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", project) or project in (".", ".."):
        raise ValueError("--project requires a project slug")
    return (root or sim_root())/"projects"/hashlib.sha256(project.encode()).hexdigest()[:24]


def atomic_record(file, value):
    if file.is_symlink(): raise RuntimeError("simulator record is a symlink")
    temp=file.with_name(file.name+"."+str(uuid.uuid4()))
    with temp.open("x") as stream:
        json.dump(value,stream);stream.write("\n");stream.flush();os.fsync(stream.fileno())
    temp.replace(file)


def read_record(project, root=None):
    directory=project_directory(project,root)
    if directory.is_symlink() or directory.parent.is_symlink(): raise RuntimeError("unsafe simulator project directory")
    file=directory/"record.json"
    if not file.exists(): return None
    if file.is_symlink() or file.stat().st_size>16384: raise RuntimeError("unsafe simulator record")
    row=json.loads(file.read_text())
    if (row.get("schema")!=1 or row.get("project")!=project or row.get("host")!=os.uname().nodename
            or not re.fullmatch(r"[0-9A-Fa-f-]{36}",row.get("udid",""))):
        raise RuntimeError("simulator ownership mismatch")
    return row


def sim_command(directory, *args, timeout=30):
    device_set=directory/"devices"
    if device_set.is_symlink(): raise RuntimeError("unsafe simulator device set")
    return subprocess.check_output(["/usr/bin/xcrun","simctl","--set",str(device_set),*args],
                                   text=True,timeout=timeout).strip()


def device_state(directory, row):
    matches=[(runtime,device) for runtime,devices in json.loads(sim_command(directory,"list","devices","-j"))["devices"].items()
             for device in devices if device["udid"]==row["udid"]]
    if len(matches)!=1 or matches[0][0]!=row["runtime"] or matches[0][1]["name"]!=row["name"]:
        raise RuntimeError("retained simulator identity readback failed")
    return matches[0][1]["state"]


def list_devices(project=None, root=None):
    root=root or sim_root()
    if root.is_symlink(): raise RuntimeError("unsafe simulator root")
    if not root.exists(): return []
    projects=[project] if project else []
    if project is None:
        for file in (root/"projects").glob("*/record.json"):
            if file.is_symlink() or file.parent.is_symlink(): raise RuntimeError("unsafe simulator record")
            projects.append(json.loads(file.read_text())["project"])
    result=[]
    for project in projects:
        row=read_record(project,root)
        if row is None: continue
        directory=project_directory(project,root)
        result.append({**row,"state":device_state(directory,row),"set":str(directory/"devices")})
    return result


@contextmanager
def host_serial(root=None):
    root=root or sim_root()
    if root.is_symlink(): raise RuntimeError("unsafe simulator root")
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    file=root/"host.lock"
    fd=os.open(file,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,"a") as lock:
        # No waiting while a compute lease is held.
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        yield


def resolve_type(directory, runtime=None, device_type=None):
    available=[r for r in json.loads(sim_command(directory,"list","runtimes","-j"))["runtimes"]
               if r.get("isAvailable") and ".iOS-" in r["identifier"]]
    if runtime:
        available=[r for r in available if runtime in (r["identifier"],r.get("name"),r.get("version"))]
    if not available: raise RuntimeError("requested installed iOS runtime is unavailable")
    selected=max(available,key=lambda r:tuple(int(n) for n in r["version"].split(".")))
    types=selected.get("supportedDeviceTypes",[])
    if device_type: types=[d for d in types if device_type in (d["identifier"],d["name"])]
    else: types=[d for d in types if d["name"].startswith("iPhone")]
    if not types: raise RuntimeError("requested simulator device type is unavailable")
    return selected["identifier"],types[0]["identifier"]


def shutdown_owned(directory,row):
    if device_state(directory,row)!="Shutdown": sim_command(directory,"shutdown",row["udid"],timeout=3)
    if device_state(directory,row)!="Shutdown": raise RuntimeError("UNVERIFIED simulator shutdown")


def boot_settle(directory,row,seconds,deadline, log=None):
    if device_state(directory,row)!="Shutdown": raise RuntimeError("retained simulator is already in use")
    started=time.monotonic()
    sim_command(directory,"boot",row["udid"],timeout=45)
    if device_state(directory,row) not in ("Booting","Booted"): raise RuntimeError("simulator boot readback failed")
    result=subprocess.run(["/usr/bin/xcrun","simctl","--set",str(directory/"devices"),"bootstatus",row["udid"],"-d"],
                          capture_output=True,text=True,timeout=max(1,min(300,deadline-time.monotonic())))
    if log: log.write(result.stdout+result.stderr);log.flush()
    if result.returncode: raise RuntimeError("simulator bootstatus failed")
    if device_state(directory,row)!="Booted": raise RuntimeError("simulator boot completion readback failed")
    warning="Data Migration Failed" in result.stdout+result.stderr
    while time.monotonic()-started<seconds:
        if time.monotonic()>=deadline: raise TimeoutError("simulator settle window exceeded task deadline")
        time.sleep(min(1,seconds-(time.monotonic()-started)))
    return dict(bootStatusExit=0,migrationWarning=warning,settleSeconds=round(time.monotonic()-started,2))


def ensure_device(project,runtime=None,device_type=None,root=None,timeout=780):
    root=root or sim_root();directory=project_directory(project,root)
    with host_serial(root):
        if directory.is_symlink() or directory.parent.is_symlink(): raise RuntimeError("unsafe simulator project directory")
        directory.mkdir(mode=0o700,parents=True,exist_ok=True)
        if (directory/"devices").is_symlink(): raise RuntimeError("unsafe simulator device set")
        (directory/"devices").mkdir(mode=0o700,exist_ok=True)
        row=read_record(project,root)
        selected,type_id=resolve_type(directory,runtime or (row["runtime"] if row else None),
                                     device_type or (row["deviceType"] if row else None))
        if row:
            if row["runtime"]!=selected or row["deviceType"]!=type_id:
                raise RuntimeError("retained simulator runtime/device type mismatch; no replacement performed")
            device_state(directory,row)
            if row.get("prewarmed") is True: return row
        else:
            name="kit-"+project
            udid=sim_command(directory,"create",name,type_id,selected)
            row=dict(schema=1,host=os.uname().nodename,project=project,name=name,udid=udid,
                     runtime=selected,deviceType=type_id,prewarmed=False,createdAt=time.time())
            atomic_record(directory/"record.json",row)
        deadline=time.monotonic()+timeout
        try:
            with (directory/"prewarm.log").open("a") as log:
                result=boot_settle(directory,row,SIM_BOOT_POLICY["cold"]["minimumSeconds"],deadline,log)
            shutdown_owned(directory,row)
            while os.getloadavg()[0]>=SIM_BOOT_POLICY["quietLoad1Below"]:
                if time.monotonic()>=deadline: raise TimeoutError("cold boot did not regain a quiet host")
                time.sleep(1)
            row={**row,**result,"prewarmed":True,"shutdownVerified":True,"prewarmedAt":time.time()}
            atomic_record(directory/"record.json",row)
            return row
        finally:
            for signum in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP): signal.signal(signum,signal.SIG_IGN)
            shutdown_owned(directory,row)


def run_device(project,command,root=None):
    root=root or sim_root();directory=project_directory(project,root)
    with host_serial(root):
        row=read_record(project,root)
        if row is None or row.get("prewarmed") is not True:
            raise RuntimeError("run res sim ensure --project before simulator tests")
        child=None
        interrupted=False
        started=time.monotonic()
        def stop(*_):
            nonlocal interrupted
            interrupted=True
            if child and child.poll() is None: child.terminate()
            raise InterruptedError("simulator run interrupted")
        for signum in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP): signal.signal(signum,stop)
        try:
            result=boot_settle(directory,row,SIM_BOOT_POLICY["warm"]["testReadySeconds"],time.monotonic()+600)
            print("KIT_SIM_BOOT="+json.dumps({**row,**result}),flush=True)
            child=subprocess.Popen(command,env={**os.environ,"KIT_SIM_UDID":row["udid"],"KIT_SIM_DEVICE_SET":str(directory/"devices")})
            return child.wait()
        finally:
            for signum in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP): signal.signal(signum,signal.SIG_IGN)
            if child and child.poll() is None:
                child.terminate()
                try: child.wait(timeout=3)
                except subprocess.TimeoutExpired: child.kill();child.wait(timeout=1)
            shutdown_owned(directory,row)
            if not interrupted:
                while time.monotonic()-started<SIM_BOOT_POLICY["warm"]["seconds"]:
                    time.sleep(min(1,SIM_BOOT_POLICY["warm"]["seconds"]-(time.monotonic()-started)))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action",choices=("ensure","list","run"))
    parser.add_argument("--project")
    parser.add_argument("--runtime")
    parser.add_argument("--device-type")
    argv=sys.argv[1:]
    separator=argv.index("--") if "--" in argv else len(argv)
    command=argv[separator+1:] if separator<len(argv) else []
    args=parser.parse_args(argv[:separator])
    if args.action=="list": print(json.dumps(list_devices(args.project)));return 0
    if not args.project: raise ValueError("--project required")
    if args.action=="ensure":
        def interrupted(*_): raise InterruptedError("simulator prewarm interrupted")
        for signum in (signal.SIGTERM,signal.SIGINT,signal.SIGHUP): signal.signal(signum,interrupted)
        row=ensure_device(args.project,args.runtime,args.device_type)
        print("KIT_SIM_RESULT="+json.dumps(row));return 0
    if not command: raise ValueError("simulator run command required")
    return run_device(args.project,command)


if __name__=="__main__":
    try: sys.exit(main())
    except subprocess.SubprocessError as error:
        print("simulator: "+type(error).__name__,file=sys.stderr);sys.exit(1)
    except (OSError,ValueError,RuntimeError,TimeoutError,InterruptedError) as error:
        print("simulator: "+str(error),file=sys.stderr);sys.exit(1)
