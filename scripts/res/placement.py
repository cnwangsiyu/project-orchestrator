"""Cross-host compute placement. Controllers retain ownership of admission and FIFO."""
import argparse
import json
import math
import os
import platform
import re
import shlex
import signal
import subprocess
import sys
import time
from pathlib import Path

from host_records import append, label
import local_control as local
import mini2_control as mini
from sim_boot_cost import sim_admission_cost, sim_boot, sim_boot_kind, sim_default_notice

RES = str(Path(__file__).resolve().with_name("res"))
WAITABLE = {"open", "load", "load5", "memory", "disk", "pressure", "fifo", "checkout-held",
            "max-claims", "io-pressure", "held", "held-or-pending", "metrics-stale-or-foreign"}


def tags(description):
    return dict(word.split("=", 1) for word in description.split() if "=" in word)


def candidate(machine, reason, spare=None):
    return dict(machine=machine, eligible=reason in WAITABLE, reason=reason,
                spareCores=round(spare, 4) if spare is not None else None,
                waitSeconds=0 if reason == "open" else None)


def devbox_rows(candidates, rank):
    # One representative per host, preserving the pool's preference tiers and affinity.
    result = {}
    for slot, box, reason, spare, description in sorted(candidates, key=lambda r: (
            r[2] != "open", r[2] not in WAITABLE, r[2] == "pool", rank(r[0]))):
        result.setdefault(box, dict(candidate("devbox:" + box, reason, spare),
                                    tags=tags(description)))
    return list(result.values())


def constraint(args, machine, fields):
    runner = machine.split(":")[0]
    if args.build_runners and runner != "main" and runner not in args.build_runners.split(","): return "runner"
    if args.darwin_build and runner == "devbox": return "runner"
    if args.pin and args.pin != machine.split(":")[0]: return "pin"
    if args.must_local_reason and machine != "main": return "must-local"
    for name in ("os", "arch"):
        if getattr(args, name) and getattr(args, name) != fields.get(name): return name
    missing = set(filter(None, args.need.split(","))) - set(fields.get("caps", "").split(","))
    # Only the main mini may price a boot for work that names no simulator capability.
    if runner != "main" and getattr(args, "sim_boot", None) in ("warm", "cold") and mini.SIM_CAP not in args.need.split(","):
        missing.add(mini.SIM_CAP)
    if missing: return "missing-cap:" + ",".join(sorted(missing))


def known_caps(root):
    """Every capability a registry row declares, plus the names that the kit's own runners request."""
    names = {"cxx", "node", "cmake-native", mini.SIM_CAP, "xcode-ios-device-compile-unsigned"}
    for line in (root/"resources.tsv").read_text().splitlines():
        fields = line.split("\t", 4)
        if len(fields) == 5: names.update(filter(None, tags(fields[4]).get("caps", "").split(",")))
    return names


def queue_blocks(directory, cost, preceding_gate, max_bypass):
    for file in sorted(directory.glob("*.json")):
        older = mini.read(file)
        if older is None: continue
        try:
            os.kill(older["controller"], 0)
            os.kill(older["pid"], 0)
        except ProcessLookupError:
            continue
        if not older.get("cost") or not max_bypass: return True
        if not local.smaller_bypass(cost, older["cost"], preceding_gate(older),
                                    older["bypasses"], max_bypass): return True
    return False


def darwin(root, args, machine):
    try:
        main = machine == "main"
        row = local.registry(root) if main else mini.registry_row(root)
        fields = tags(row[4])
        if main:
            fields.setdefault("os", sys.platform)
            fields.setdefault("arch", platform.machine())
        reason = constraint(args, machine, fields)
        if reason or row[2] != "open": return candidate(machine, reason or "policy")
        details = {}
        kind = sim_boot_kind(getattr(args, "sim_boot", None), args.need)
        if main:
            if not local.activated(root): return candidate(machine, "unmigrated-local")
            cfg, parsed = local.configuration(root)
            sample = local.sample_with_refresh(root, cfg, parsed)
            _, cost = local.cost_for(args, cfg, sample)
            if kind != "none": cost = sim_admission_cost(cost, sim_boot(kind, sample["cores"]))
            now = time.time()
            reason = local.gate(root, cfg, sample, cost, details, now=now)
            if kind != "none" and local.claims(root): reason = "simulator-boot-exclusive"
            if reason == "open" and queue_blocks(root/"local-waiters", cost,
                    lambda old: local.gate(root, cfg, sample, old["cost"], now=now), cfg["LOCAL_MAX_BYPASS"]):
                reason = "fifo"
            if reason == "open" and args.lane and (root/"locks"/(args.lane+".d")).exists():
                reason = "held"
            if reason == "open" and any(v.get("build") and v.get("checkout") in
                    (None, local.checkout_identity(args)) for _, v in local.claims(root)):
                reason = "checkout-held"
        else:
            dynamic = mini.dynamic_row(row)
            cost = mini.weights(mini_args(args))
            cores = mini.numeric_metric(mini.metrics(root, time.time()).get("cores"), True)
            if kind != "none" and cores is not None: cost = sim_admission_cost(cost, sim_boot(kind, cores))
            reason = mini.admission(root, mini.config(root), time.time(), cost[2],
                                    args.need.split(",") if args.need else [],
                                    cost=cost if dynamic else None, details=details, sim_kind=kind)
            if reason == "open" and not dynamic and mini.lease_holds(root): reason = "held"
            if reason == "open" and queue_blocks(root/"mini2-waiters", cost,
                    lambda old: mini.queued_admission(root, mini.config(root), time.time(), old), mini.MAX_BYPASS if dynamic else 0):
                reason = "fifo"
        charged = details.get("chargedCores")
        spare = details["limits"][0] - charged - cost[0] if charged is not None else None
        row = candidate(machine, reason, spare)
        # The main controller queues a boot until the host is empty.
        if kind != "none" and reason == "simulator-boot-exclusive": row["eligible"] = True
        return row
    except (local.LocalConfigError, local.MetricsUnavailable) as error:
        return dict(candidate(machine, local.failure_gate(error)), detail=str(error))
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        return candidate(machine, "invalid-registry-config-or-metrics")


def mini_args(args):
    # The mini2 package runner verifies the transferred lease's disk weight.
    # Keep its existing wrapper default without changing the devbox reservation.
    if args.build_runners and args.disk_gib is None:
        args = argparse.Namespace(**{**vars(args), "disk_gib": 16})
    if args.profile != "medium": return args
    values = vars(args).copy()
    values.update(profile="heavy", cores=args.cores or 2, mem_gib=args.mem_gib or 4,
                  disk_gib=8 if args.disk_gib is None else args.disk_gib)
    return argparse.Namespace(**values)


def costs(args):
    flags = []
    for name in ("cores", "mem_gib", "disk_gib"):
        value = getattr(args, name)
        if value is not None: flags.extend(["--" + name.replace("_", "-"), (format(value, "f").rstrip("0").rstrip(".") or "0")])
    return flags


def calculate(root, args, *, exclude=None, deadline=None):
    macs = [darwin(root, args, host) for host in ("main", "mini2") if host != exclude]
    pool = "devbox-cn-light" if args.profile == "light" else "devbox-cn"
    timeout = None if deadline is None else local.probe_remaining(deadline)
    result = subprocess.run([RES, "place-devboxes", pool, args.need, "--project", args.project,
                             *costs(args)], capture_output=True, text=True, env=dict(os.environ, RES_DIR=str(root)),
                            timeout=timeout)
    if result.returncode:
        # A bad pool cache must close only that pool. Keep its registered hosts
        # visible and let the independent Darwin controllers answer normally.
        boxes = {}
        for line in (root/"resources.tsv").read_text().splitlines():
            fields = line.split("\t", 4)
            if len(fields) != 5 or not fields[0].startswith("devbox-") or fields[1] != "remote": continue
            match = re.search(r"\b[\w.-]+@([A-Za-z0-9][A-Za-z0-9.-]*)", fields[4])
            if match:
                host = match[1].rstrip(".")
                boxes[host] = dict(candidate("devbox:"+host, "invalid-pool-state"), tags=tags(fields[4]))
        boxes = list(boxes.values())
    else:
        boxes = json.loads(result.stdout)
    for row in boxes:
        reason = constraint(args, row["machine"], row.pop("tags"))
        if reason: row.update(candidate(row["machine"], reason, row["spareCores"]))
    boxes.sort(key=lambda r: (r["reason"] != "open", not r["eligible"]))
    for row in macs + boxes:
        machine = row["machine"]
        if machine == "main":
            cmd = ["wait-build", "--profile", args.profile, *costs(args)]
        elif machine == "mini2":
            request = mini_args(args)
            cmd = ["wait-pool", "mini2", "--profile", request.profile, *costs(request)]
        else:
            cmd = ["wait-pool", pool, *costs(args)]
            others = [v["machine"][7:] for v in boxes if v is not row]
            if others: cmd += ["--hard-exclude-host", ",".join(others)]
        if machine == "main" and args.lane: cmd += ["--lane", args.lane]
        if args.need: cmd += ["--need", args.need]
        if machine in ("main", "mini2") and getattr(args, "sim_boot", None): cmd += ["--sim-boot", args.sim_boot]
        row["argv"] = cmd
    if args.build_runners:
        # A portable recipe prefers devbox, then mini2, then main. Do not
        # queue on a preferred host when a compatible fallback can admit now.
        return sorted(boxes + list(reversed(macs)), key=lambda r: (r["reason"] != "open", not r["eligible"]))
    # Merge the ordered devbox stream with the two Darwin hosts; sorting all hosts
    # by CPU again would discard the devbox tier/affinity decision.
    def order(row):
        return (row["reason"] != "open", not row["eligible"],
                -(row["spareCores"] if row["spareCores"] is not None else -math.inf))
    ranked = []
    while macs or boxes:
        choices = macs + boxes[:1]
        best = min(choices, key=order)
        if best["machine"] == "main" and best["reason"] == "open" and best["spareCores"] is not None:
            close = [r for r in choices if r is not best and r["reason"] == "open" and
                     r["spareCores"] is not None and r["spareCores"] >= .8 * best["spareCores"]]
            if close: best = min(close, key=order)
        (macs if best in macs else boxes).remove(best)
        ranked.append(best)
    return ranked


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    for name in ("need", "os", "arch", "project", "must-local-reason"):
        p.add_argument("--" + name, default="")
    p.add_argument("--profile", choices=("heavy", "medium", "light"), default="heavy")
    p.add_argument("--build-runners", choices=("devbox", "mini2", "devbox,mini2"), help="runners configured for a portable build")
    p.add_argument("--sim-boot", choices=("none", "warm", "cold"), help="simulator this run boots; prices both minis")
    p.add_argument("--darwin-build", action="store_true", help=argparse.SUPPRESS)
    p.add_argument("--lane", default="")
    p.add_argument("--pin", choices=("main", "mini2", "devbox"))
    for name in ("cores", "mem-gib", "disk-gib"):
        p.add_argument("--" + name, type=float)
    p.add_argument("operation", choices=("place", "claim-any"))
    for name in ("by", "task", "for"):
        p.add_argument("--" + name, dest="purpose" if name == "for" else name, default="")
    p.add_argument("--pid", type=int)
    p.add_argument("--wrapper", action="store_true")
    p.add_argument("--timeout", type=float, default=0)
    p.add_argument("--json", action="store_true")
    p.set_defaults(checkout="", action="wait-build", resource="")
    return p


def local_hint(root, need, profile, project, cores=None, mem_gib=None, disk_gib=None, *, deadline=None, sim_boot=None):
    try:
        args = parser().parse_args(["place", "--need", need, "--profile", profile, "--project", project])
        args.cores, args.mem_gib, args.disk_gib, args.sim_boot = cores, mem_gib, disk_gib, sim_boot
        rows = calculate(root, args, exclude="main", deadline=deadline)
        row = next((r for r in rows if r["reason"] == "open"), None)
        if row:
            cmd = shlex.join(["res", *row["argv"], "--project", project])
            print("main mini busy; "+row["machine"]+" can take this now: "+cmd+
                  ' --by "$holder" --task "$task" --for "$purpose" --pid "$$" --timeout 60', file=sys.stderr)
    except (ValueError, OSError, subprocess.SubprocessError):
        pass


def reconsider(*, deadline=None):
    """Called outside the admission guard, only after an unsuccessful attempt."""
    context = os.environ.get("RES_PLACEMENT_REQUEST")
    if not context: return
    request = argparse.Namespace(**json.loads(context))
    current = os.environ["RES_PLACEMENT_MACHINE"]
    try:
        rows = calculate(mini.root_dir(), request, exclude="main" if current=="main" else None, deadline=deadline)
    except (TimeoutError, subprocess.TimeoutExpired):
        return
    other = next((r for r in rows if r["machine"] != current and r["reason"] == "open"), None)
    if other:
        print("re-place=" + other["machine"], flush=True)
        raise SystemExit(75)


def claim(root, args):
    if not all((args.by, args.project, args.task, args.purpose)) or not args.pid or args.pid <= 1:
        raise ValueError("claim-any requires --by --project --task --for --pid")
    if not math.isfinite(args.timeout) or args.timeout < 0: raise ValueError("invalid timeout")
    if not mini.process_start(args.pid): raise ValueError("holder exited")
    deadline = time.monotonic() + args.timeout * 60
    preferred = None
    while True:
        rows = calculate(root, args)
        possible = [r for r in rows if r["eligible"]]
        chosen = next((r for r in possible if r["machine"] == preferred and r["reason"] == "open"),
                      possible[0] if possible else None)
        append(root, "admission", dict(type="placement", project=label(args.project), task=label(args.task),
               profile=args.profile, chosen=chosen["machine"] if chosen else None,
               candidates=[{k:r[k] for k in ("machine","reason","spareCores","waitSeconds")} for r in rows]))
        if not chosen: raise ValueError("no eligible machine: " + ", ".join(r["machine"]+"="+r["reason"] for r in rows))
        machine = chosen["machine"]
        cmd = [RES, *chosen["argv"], "--timeout", "%.8f" % (max(0, deadline-time.monotonic())/60),
               "--by", args.by, "--project", args.project, "--task", args.task,
               "--for", args.purpose, "--pid", str(args.pid)]
        if machine == "main" and args.wrapper: cmd.append("--wrapper")
        env = dict(os.environ, RES_DIR=str(root), RES_PLACEMENT_MACHINE=machine, RES_PLACEMENT_REQUEST=json.dumps(vars(args)),
                   RES_SIM_BOOT_NOTICED="1")
        with subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, env=env, start_new_session=True) as proc:
            def cancel(sig, frame):
                try: os.killpg(proc.pid, sig)
                except ProcessLookupError: pass
            handlers = {sig:signal.signal(sig,cancel) for sig in (signal.SIGINT,signal.SIGTERM,signal.SIGHUP)}
            try: output, _ = proc.communicate()
            finally:
                for sig, handler in handlers.items(): signal.signal(sig,handler)
        if proc.returncode == 75:
            if time.monotonic() >= deadline: raise ValueError("placement timed out")
            preferred = output.strip().split("re-place=")[-1]
            continue
        if proc.returncode: raise SystemExit(proc.returncode if proc.returncode > 0 else 128-proc.returncode)
        if machine == "mini2":
            lease = json.loads(output)["slot"]
            release = ["return",lease,"--by",args.by,"--receipt","CLEAN_RECEIPT"]
        elif machine == "main":
            lease = re.search(r"^build-id=(heavy-build(?:-\d+)?)$",output,re.M)[1]
            release = ["return-build","--by",args.by,"--pid",str(args.pid)]
        else:
            lease = re.search(r"^slot=(devbox-cn-[\w.-]+)$",output,re.M)[1]
            release = ["return",lease,"--by",args.by]
        print("machine="+machine+" lease="+lease)
        if machine == "main": print(output.rstrip())
        print("return="+shlex.join(["res",*release]))
        return


def main():
    args = parser().parse_args()
    if args.build_runners and (args.pin or args.must_local_reason or args.lane):
        raise ValueError("portable builds cannot pin a host or lane; use heavy-build.sh --needs REASON -- COMMAND for main-only builds")
    if args.lane and (args.pin != "main" or not re.fullmatch(r"heavy-lane-[1-9][0-9]*",args.lane)):
        raise ValueError("--lane requires --pin main and a heavy-lane ID")
    if args.need and not re.fullmatch(r"[\w.:-]+(?:,[\w.:-]+)*", args.need): raise ValueError("invalid --need")
    known = known_caps(mini.root_dir())
    unknown = set(filter(None, args.need.split(","))) - known
    if unknown:
        raise ValueError("unknown capability " + ",".join(sorted(unknown)) + "; known: " + ", ".join(sorted(known)))
    for value, minimum in ((args.cores, .25), (args.mem_gib, .25), (args.disk_gib, 0)):
        if value is not None and not (minimum <= value <= 65536): raise ValueError("invalid cost")
    sim_default_notice("res place" if args.operation == "place" else "res claim-any", args.sim_boot, args.need)
    if args.operation == "claim-any": return claim(mini.root_dir(), args)
    rows = calculate(mini.root_dir(), args)
    for row in rows:
        row["command"] = shlex.join(["res", *row.pop("argv")]) + ' --by "$holder" --project ' + (
            shlex.quote(args.project) if args.project else '"$project"') + ' --task "$task" --for "$purpose" --pid "$$" --timeout 60'
    chosen = next((r["machine"] for r in rows if r["eligible"]), None)
    if args.json: print(json.dumps(dict(chosen=chosen, candidates=rows)))
    else: print("chosen=" + (chosen or "none") + " " + " | ".join(
        f"{r['machine']}={r['reason']} eligible={str(r['eligible']).lower()} spareCores={r['spareCores']} wait={r['waitSeconds'] if r['waitSeconds'] is not None else 'unknown'} [{r['command']}]" for r in rows))




def batch_layout(hosts, critical, target, elapsed, isolated):
    """Choose from fresh, admissible capacities. Unknown future queue time gets no bid.

    hosts are in pool rank order, with separate limits for one packed claim
    and concurrent independent claims. All lanes have the same unit weight.
    """
    plans = []
    for width, seconds in enumerate(critical, 1):
        if not isolated or width == 1:
            for host in hosts:
                if host["packed"] >= width:
                    plans.append(([(host, width)], "weighted-single", seconds))
        if width == 1: continue
        # Try every overhead threshold. At each threshold the largest available
        # capacities give the minimum host count for equal-weight lanes.
        for overhead in sorted({host["overhead"] for host in hosts}):
            ready = [host for host in hosts if host["overhead"] <= overhead and host["split"]]
            ready.sort(key=lambda host: -host["split"])
            layout = []
            remaining = width
            for host in ready:
                count = min(remaining, host["split"])
                layout.append((host, count))
                remaining -= count
                if not remaining: break
            if not remaining:
                plans.append((layout, "same-host-claims" if len(layout) == 1 else "split-hosts", seconds))
    if not plans: return None

    def details(plan):
        layout, strategy, critical_path = plan
        overhead = max(host["overhead"] for host, _ in layout)
        return elapsed + overhead + critical_path, overhead

    def priority(plan):
        layout, strategy, _ = plan
        eta, _ = details(plan)
        packed = strategy == "weighted-single"
        used = len(layout)
        rank = min(host["rank"] for host, _ in layout)
        if eta <= target:
            return (0, used, not packed, eta, rank)
        return (1, eta, used, not packed, rank)

    plan = min(plans, key=priority)
    layout, strategy, critical_path = plan
    eta, overhead = details(plan)
    claims = [(host, n) for host, n in layout] if strategy == "weighted-single" else [
        (host, 1) for host, n in layout for _ in range(n)]
    return claims, dict(strategy=strategy, hosts=len(layout), workers=sum(n for _, n in layout),
                        queueSec=round(elapsed, 3), preparationCleanupSec=overhead,
                        criticalPathSec=critical_path, etaSec=round(eta, 3), targetSec=target,
                        constraint="fewest-hosts-within-target" if eta <= target else "no-ready-layout-meets-target")


def read_batch(file):
    with open(file, encoding="utf-8") as stream:
        batch = json.load(stream)
    if not isinstance(batch, dict) or set(batch) != {"critical", "target", "overhead", "isolated", "estimate"}:
        raise ValueError("invalid batch file")

    def seconds(value):
        return type(value) in (int, float) and 0 <= value <= 86400

    critical = batch["critical"]
    if (not isinstance(critical, list) or not 1 <= len(critical) <= 64
            or not all(seconds(v) and v > 0 for v in critical)
            or not seconds(batch["target"]) or batch["target"] <= 0 or not seconds(batch["overhead"])
            or type(batch["isolated"]) is not bool or batch["estimate"] not in ("measured", "missing-unit-timing")):
        raise ValueError("invalid batch estimates")
    return batch


if __name__ == "__main__":
    try: main()
    except (ValueError, OSError) as error:
        sys.exit("res place: " + str(error))
