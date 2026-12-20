"""Disk measurements and employee capacity floor for devboxes."""
import math
import os
import re
from pathlib import Path

GIB = 2**30


def employee_disk_reserve_gib(total_gib):
    # Matches VAK employee-auth/capacity.ts: max(2 GiB, ceil(10% of
    # filesystem bytes)). This is disk capacity, not the sample's RAM totalGiB.
    if type(total_gib) not in (int, float) or not 0 < total_gib < 2**53 / GIB:
        return None
    return max(2, math.ceil(total_gib * GIB / 10) / GIB)


def registered_inputs_mount(description):
    values = re.findall(r'(?:^|\s)inputs-mount=(\S*)', description)
    if not values:
        return None
    if (len(values) != 1 or not re.fullmatch(r'(?:/[A-Za-z0-9_.-]+)+', values[0])
            or any(part in ('.', '..') for part in values[0].split('/'))):
        raise ValueError('invalid registered inputs mount')
    return values[0]


def probe_inputs_disk(root, mount):
    """Measure only the intended disk; an absent bind mount must not fall back to / ."""
    if not mount:
        return {}
    result = dict(diskRoot=str(root), inputsMount=str(mount))
    cache = Path(root)/'inputs'
    try:
        if (cache.is_symlink() or Path(mount).resolve() != Path(mount) or not os.path.ismount(mount)
                or not cache.is_dir() or not os.path.ismount(cache)
                or cache.stat().st_dev != os.stat(mount).st_dev or cache.stat().st_dev == os.stat(root).st_dev):
            return result
        disk = os.statvfs(cache)
    except (OSError, RuntimeError):
        return result
    return dict(result, inputsFreeGiB=disk.f_bavail*disk.f_frsize/GIB,
                inputsTotalGiB=disk.f_blocks*disk.f_frsize/GIB)


def valid_inputs_disk(sample, root, mount):
    free = sample.get('inputsFreeGiB')
    total = sample.get('inputsTotalGiB')
    return (bool(root and mount) and sample.get('diskRoot') == root and sample.get('inputsMount') == mount
            and type(free) in (int, float) and employee_disk_reserve_gib(total) is not None and 0 <= free <= total)
