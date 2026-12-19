"""Disk floor for the stock VAK employee-capacity policy on devboxes."""
import math

GIB = 2**30


def employee_disk_reserve_gib(total_gib):
    # Matches VAK employee-auth/capacity.ts: max(2 GiB, ceil(10% of
    # filesystem bytes)). This is disk capacity, not the sample's RAM totalGiB.
    if type(total_gib) not in (int, float) or not 0 < total_gib < 2**53 / GIB:
        return None
    return max(2, math.ceil(total_gib * GIB / 10) / GIB)
