"""Shared weighted headroom calculation for remote host leases.

Callers own metric validation, policy, locking, reservation lifetimes and I/O
gates. Keeping this arithmetic common prevents host allocators from drifting.
"""
import math
import datetime
if "sim_effective_cost" not in globals():
    import importlib.util
    from pathlib import Path
    _sim_spec = importlib.util.spec_from_file_location("sim_boot_cost", Path(__file__).with_name("sim_boot_cost.py"))
    _sim_module = importlib.util.module_from_spec(_sim_spec)
    _sim_spec.loader.exec_module(_sim_module)
    sim_effective_cost = _sim_module.sim_effective_cost


def numeric_metric(value, positive=False):
    if type(value) not in (int,float): return None
    try:
        return value if math.isfinite(value) and (value>0 if positive else value>=0) else None
    except OverflowError: return None


def iso_timestamp(value):
    if numeric_metric(value) is None: return None
    try: return datetime.datetime.fromtimestamp(value,datetime.timezone.utc).isoformat()
    except (ValueError,OverflowError,OSError): return None


def cached_timestamp(value):
    if isinstance(value,str):
        try:
            parsed=datetime.datetime.fromisoformat(value.replace("Z","+00:00"))
            return value if parsed.tzinfo and parsed.timestamp()>=0 else None
        except (ValueError,OverflowError,OSError): return None
    return None


def json_safe(value):
    if isinstance(value,float) and not math.isfinite(value): return None
    if isinstance(value,dict): return {name:json_safe(item) for name,item in value.items()}
    if isinstance(value,(list,tuple)): return [json_safe(item) for item in value]
    return value


def smaller_bypass(cost, older_cost, reason, count, maximum):
    return (reason in ("load","memory","disk") and count < maximum
            and all(x <= y for x,y in zip(cost,older_cost))
            and any(x < y for x,y in zip(cost,older_cost)))


def reservation_totals(leases):
    """Retain every declared peak until return or ownership-proven reclamation."""
    costs=[]
    for lease in leases:
        cost=sim_effective_cost(lease)
        if not isinstance(cost,list) or len(cost)!=3 or any(numeric_metric(v) is None for v in cost) or cost[0]<=0 or cost[1]<=0:
            raise ValueError("legacy-or-incomplete-hold")
        costs.append(list(cost))
    amounts=tuple(sum(cost[i] for cost in costs) for i in range(3))
    if any(numeric_metric(value) is None for value in amounts): raise ValueError("invalid reservation total")
    return amounts


def reservation_ages(leases, now, seconds):
    """Unknown or not-yet-covered acquisition times retain their full peak."""
    young, old = [], []
    for lease in leases:
        start = lease.get("start")
        if isinstance(start,str):
            try: start = float(start)
            except ValueError: start = None
        covered = (numeric_metric(start,True) is not None
                   and start <= now and now-start >= seconds)
        (old if covered else young).append(lease)
    young_cpu, young_mem, _ = reservation_totals(young)
    old_cpu, old_mem, _ = reservation_totals(old)
    return dict(youngCores=young_cpu,oldCores=old_cpu,
                youngGiB=young_mem,oldGiB=old_mem)


def headroom(load, available, free, reserved, cost, load_limit, memory_floor, disk_floor):
    cpu, memory, disk = reserved
    if free - disk - cost[2] < disk_floor:
        return "disk"
    if available - memory - cost[1] < memory_floor:
        return "memory"
    if load + cpu + cost[0] > load_limit:
        return "load"
    return "open"


def decaying_load1(sample, limit):
    """Optional one-minute evidence; missing/invalid evidence keeps load5."""
    if type(sample.get("load1WindowSeconds")) is not int or sample["load1WindowSeconds"] != 60:
        return False
    short = numeric_metric(sample.get("load1"))
    long = numeric_metric(sample.get("load5"))
    return short is not None and long is not None and short <= limit < long
