"""User launchd monitor; two failures close admission, two successes recover."""
import argparse
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import sys
sys.dont_write_bytecode = True
import time

ENTRY = Path(__file__).resolve()
_store = ENTRY.parents[4] if len(ENTRY.parents) > 4 and ENTRY.parents[3].name == "trees" else None
PUBLIC_ENTRY = ENTRY
if _store and _store.name.startswith(".") and _store.name.endswith("-releases"):
    PUBLIC_ENTRY = _store.parent / _store.name[1:-len("-releases")] / ENTRY.relative_to(ENTRY.parents[2])
if __name__ == "__main__" and Path(__file__) != ENTRY and PUBLIC_ENTRY != ENTRY:
    os.execv(sys.executable, [sys.executable, "-B", str(ENTRY), *sys.argv[1:]])

from mini2_control import root_dir, config, guard, read, atomic, observe, pending_reconciles, record_retry, recovery_reason, stored_lease, MONITOR_INTERVAL
from mini2_link import observation


def deliver(root):
    with guard(root):
        cfg = config(root)
        state = read(root/"mini2-link.json", {})
        if cfg["maintenance"]: return
        while state.get("outbox"):
            row = state["outbox"][0]
            try:
                node = Path.home()/".nvm/versions/node/v22.17.0/bin/node"
                result = subprocess.run([str(node), str(ENTRY.parents[1]/"mini2-alert.mjs"),
                    cfg["owner"], row["id"], row["tag"], row["reason"], str(row["at"])],
                    env={**os.environ, "RULES_SHARED":str(root)}, capture_output=True, timeout=15, check=True)
                if not json.loads(result.stdout).get("delivered"): raise ValueError("not delivered")
            except (OSError, ValueError, subprocess.SubprocessError):
                state["alert"]="FAILED"; atomic(root/"mini2-link.json",state); return
            state["outbox"].pop(0)
            state["alert"]="DELIVERED"
            atomic(root/"mini2-link.json",state)


def recovery_attempt(command, root, timeout=155):
    # Node's SSH and probe children inherit this new group. Cancel the owned
    # group, not just its leader, so killing Node cannot strand SSH.
    with subprocess.Popen(command,env={**os.environ,"RES_DIR":str(root)},start_new_session=True,
                          stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True) as proc:
        try: output,_=proc.communicate(timeout=timeout)
        except BaseException as error:
            try: os.killpg(proc.pid,signal.SIGKILL)
            except ProcessLookupError: pass
            proc.communicate()
            if isinstance(error,subprocess.TimeoutExpired): return "recovery-timeout"
            raise
        if proc.returncode == 0: return None
        try: return recovery_reason(json.loads(output)["reason"])
        except (TypeError,ValueError,KeyError): return "cleanup-unconfirmed"


def reconcile_retained(root, *, session_sweep=False):
    node=Path.home()/".nvm/versions/node/v22.17.0/bin/node"
    runner=ENTRY.parents[1]/"mini2-run.mjs"
    counts=dict(released=0, retained=0)
    failures=[]
    candidates = pending_reconciles(root,due_only=not session_sweep)
    if session_sweep: counts["deferred"] = candidates[4:]
    for candidate in candidates[:4] if session_sweep else candidates:
        lease = stored_lease(root,candidate["slot"])
        try: reason=recovery_attempt([str(node),str(runner),"auto-reconcile",json.dumps(candidate)],root)
        except OSError: reason="recovery-runner-unavailable"
        if reason is None:
            counts["released"]+=1
        else:
            reason=recovery_reason(reason)
            counts["retained"]+=1
            failure=dict(slot=candidate["slot"],runId=candidate["runId"],reason=reason)
            if session_sweep:
                failure.update(generation=candidate["generation"],project=lease.get("project"),task=lease.get("task"))
            failures.append(failure)
            record_retry(root,candidate,reason)
    if failures: counts["failures"]=failures
    return counts


def once(root, *, link_only=False):
    with guard(root): cfg = config(root)
    sample = observation("maintenance" if cfg["maintenance"] else "probe")
    # A maintenance transition during the probe must discard in-flight evidence.
    with guard(root):
        if config(root)["generation"] != cfg["generation"]:
            return {"link":"UNKNOWN", "reason":"config-changed"}
    result = observe(root, sample, generation=cfg["generation"])
    deliver(root)
    if not link_only and result.get("link") == "UP" and not result.get("maintenance"):
        result["reconciliation"]=reconcile_retained(root)
    facts=read(root/"mini2-facts.json",{})
    if result.get("link") == "UP" and not result.get("maintenance") and not 0 <= time.time()-facts.get("at",0) < 3600:
        node=Path.home()/".nvm/versions/node/v22.17.0/bin/node"
        runner=ENTRY.parents[1]/"mini2-run.mjs"
        refresh='const m=await import(process.argv[1]); await m.refresh({observeLink:false});'
        checked=subprocess.run([str(node),"--input-type=module","-e",refresh,runner.as_uri()],
                               env={**os.environ,"RES_DIR":str(root)},capture_output=True,timeout=60)
        if checked.returncode: result["factsRefresh"]="FAILED"
    return result


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--link-only", action="store_true")
    parser.add_argument("--session-sweep", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--install", action="store_true")
    args=parser.parse_args()
    root=root_dir()
    if args.session_sweep:
        print(json.dumps(reconcile_retained(root,session_sweep=True)))
    elif args.dry_run:
        import tempfile
        with tempfile.TemporaryDirectory(prefix="mini2-alarm-dry-") as temp:
            scratch=Path(temp)
            for i,link in enumerate(("UNKNOWN", "UNKNOWN", "UNKNOWN", "UP", "UP", "UP")):
                value=observe(scratch, {"link":link,"reason":"dry-run"},now=time.time()+i*300)
            print(json.dumps(dict(tags=[x["tag"] for x in value["outbox"]], maintenance=value["maintenance"], delivered=False)))
    elif args.install:
        target=Path.home()/"Library/LaunchAgents/com.bytedance.orchestrator.mini2-link.plist"
        if target.exists(): raise ValueError("mini2 launch agent already exists")
        target.parent.mkdir(parents=True,exist_ok=True)
        payload=dict(Label="com.bytedance.orchestrator.mini2-link",
                     ProgramArguments=[sys.executable,"-B",str(PUBLIC_ENTRY),"--once"],
                     EnvironmentVariables={"RES_DIR":str(root)}, StartInterval=MONITOR_INTERVAL, RunAtLoad=True,
                     StandardOutPath=str(root/"mini2-monitor.log"), StandardErrorPath=str(root/"mini2-monitor-error.log"))
        with target.open("xb") as stream: plistlib.dump(payload,stream)
        subprocess.run(["/bin/launchctl","bootstrap","gui/"+str(os.getuid()),str(target)],check=True)
        print(str(target))
    else:
        print(json.dumps(once(root,link_only=args.link_only)))


if __name__ == "__main__": main()
