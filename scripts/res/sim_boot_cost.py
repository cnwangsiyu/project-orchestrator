"""One simulator boot price for both Darwin allocators.

Warm recovery was observed at 294.44 seconds on a ten-core host (W1446).
Cold recovery was not observed through 180 seconds, so cold reservations
remain exclusive until explicitly completed with a settled receipt.
"""
import json
import math
import os
from pathlib import Path
import sys
import time

if "SIM_BOOT_POLICY" not in globals():
    SIM_BOOT_POLICY = json.loads(Path(__file__).with_name("simulator-costs.json").read_text())


SIM_BOOT_CAP = "xcode-ios-sim-compile"


def sim_boot_kind(setting, need):
    """What a request boots: its own setting, or the default for its capability."""
    if setting is not None:
        return setting
    return "warm" if SIM_BOOT_CAP in need.split(",") else "none"


def sim_default_notice(prefix, setting, need):
    """Tell a caller once that it relies on a default that will change."""
    if setting is not None or SIM_BOOT_CAP not in need.split(",") or os.environ.get("RES_SIM_BOOT_NOTICED"):
        return
    print(prefix+": notice: no --sim-boot given, so this request is priced as a warm simulator boot; "
          "the default will change to none. Set --sim-boot none (compile only), warm or cold "
          "(heavy-build.sh: HEAVY_BUILD_SIM_BOOT)", file=sys.stderr, flush=True)


def sim_number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def sim_quiet(sample):
    """The settle receipt's quiet rule, applied to a marked one-minute host sample."""
    return (type(sample.get("load1WindowSeconds")) is int and sample["load1WindowSeconds"] == 60
            and sim_number(sample.get("load1")) and sample["load1"] < SIM_BOOT_POLICY["quietLoad1Below"])


def sim_boot(kind, host_cores):
    if kind not in ("warm", "cold") or not sim_number(host_cores) or host_cores < 1:
        raise ValueError("invalid simulator boot price")
    return dict(schema=1, kind=kind, reserveCores=math.ceil(host_cores), startedAt=None, settledAt=None)


def sim_boot_active(lease, now=None):
    boot = lease.get("simBoot")
    if boot is None:
        return False
    now = time.time() if now is None else now
    if (not isinstance(boot, dict) or type(boot.get("schema")) is not int or boot.get("schema") != 1 or boot.get("kind") not in ("warm", "cold")
            or not sim_number(boot.get("reserveCores")) or boot["reserveCores"] < 1 or not sim_number(now)):
        raise ValueError("invalid simulator boot reservation")
    start, end = boot.get("startedAt"), boot.get("settledAt")
    if start is None:
        if end is not None:
            raise ValueError("simulator settled before boot")
        return True
    if not sim_number(start) or start > now:
        raise ValueError("invalid simulator boot clock")
    rule = SIM_BOOT_POLICY[boot["kind"]]
    if end is not None:
        if not sim_number(end) or end > now or end - start < rule["minimumSeconds"]:
            raise ValueError("invalid simulator settle receipt")
        return False
    return rule["seconds"] is None or now - start < rule["seconds"]


def sim_effective_cost(lease, now=None):
    cost = lease.get("weights")
    if not isinstance(cost, list) or len(cost) != 3:
        return cost
    if any(not sim_number(value) for value in cost) or cost[0]<=0 or cost[1]<=0:
        raise ValueError("invalid simulator declared cost")
    return [max(cost[0], lease["simBoot"]["reserveCores"]), *cost[1:]] if sim_boot_active(lease, now) else cost


def sim_alert_suppressed(lease, now=None):
    now = time.time() if now is None else now
    if sim_boot_active(lease, now):
        return True
    boot = lease.get("simBoot")
    if boot is None:
        return False
    end = boot.get("settledAt")
    if end is None:
        end = boot["startedAt"] + SIM_BOOT_POLICY[boot["kind"]]["seconds"]
    return now < end + SIM_BOOT_POLICY["alertGraceSeconds"]


def sim_admission_cost(cost, boot):
    return [max(cost[0], min(boot["reserveCores"], SIM_BOOT_POLICY[boot["kind"]]["admissionCores"])), *cost[1:]]


def sim_begin(lease, now=None):
    now = time.time() if now is None else now
    sim_boot_active(lease, now)
    boot = lease.get("simBoot")
    if boot is None or boot["startedAt"] is not None:
        raise ValueError("simulator boot already started or unpriced")
    return {**lease, "simBoot": {**boot, "startedAt": now}}


def sim_complete(lease, receipt, now=None):
    now = time.time() if now is None else now
    sim_boot_active(lease, now)
    boot = lease.get("simBoot")
    if (boot is None or boot["startedAt"] is None or not isinstance(receipt, dict)
            or not isinstance(lease.get("generation"),str) or not lease["generation"]
            or not isinstance(lease.get("runId"),str) or not lease["runId"]
            or receipt.get("generation") != lease.get("generation") or receipt.get("runId") != lease.get("runId")
            or receipt.get("settled") is not True or type(receipt.get("bootStatusExit")) is not int or receipt.get("bootStatusExit") != 0
            or not sim_number(receipt.get("load1")) or receipt["load1"] >= SIM_BOOT_POLICY["quietLoad1Below"]):
        raise ValueError("simulator boot lacks a matching settled receipt")
    result = {**lease, "simBoot": {**boot, "settledAt": now}}
    sim_boot_active(result, now)
    return result
