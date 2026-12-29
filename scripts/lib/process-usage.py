"""CPU totals of this user's processes on macOS, including children that already exited.

`ps` cannot report reaped children (its -S flag has no effect on macOS), but proc_pid_rusage can. Output is
NUL-separated: a "1" version field, then pid, ppid, start second, own CPU ns, reaped-children CPU ns, name and cwd
for each process. Process arguments and environments are never read.
"""
import ctypes
import os
import struct
import sys

PROC_PIDTBSDINFO, PROC_PIDVNODEPATHINFO = 3, 9
BSD_SIZE, VNODE_PATHS_SIZE, VNODE_INFO_SIZE, MAXPATHLEN = 136, 2352, 152, 1024
RUSAGE_INFO_V2 = 2


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


def main():
    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
    timebase = Timebase()
    ctypes.CDLL(None).mach_timebase_info(ctypes.byref(timebase))
    pids = (ctypes.c_int * 16384)()
    count = lib.proc_listallpids(pids, ctypes.sizeof(pids))
    if count <= 0 or not timebase.denom:
        return 1
    uid, out = os.getuid(), [b"1"]
    bsd = ctypes.create_string_buffer(BSD_SIZE)
    paths = ctypes.create_string_buffer(VNODE_PATHS_SIZE)
    usage = (ctypes.c_uint64 * 64)()
    for pid in pids[:count]:
        # Other users' processes are refused by the kernel; `ps` covers them.
        if lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, ctypes.c_uint64(0), bsd, BSD_SIZE) != BSD_SIZE:
            continue
        ppid, owner = struct.unpack_from("=II", bsd, 16)
        if owner != uid or lib.proc_pid_rusage(pid, RUSAGE_INFO_V2, usage):
            continue
        name = bsd.raw[64:96].split(b"\0", 1)[0] or bsd.raw[48:64].split(b"\0", 1)[0]
        started = struct.unpack_from("=Q", bsd, 120)[0]
        cwd = b""
        if lib.proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, ctypes.c_uint64(0), paths, VNODE_PATHS_SIZE) == VNODE_PATHS_SIZE:
            cwd = paths.raw[VNODE_INFO_SIZE:VNODE_INFO_SIZE + MAXPATHLEN].split(b"\0", 1)[0]
        # rusage_info_v2 after the 16-byte uuid: user and system time, then (at 12 and 13) those of reaped children.
        own, children = ((usage[at] + usage[at + 1]) * timebase.numer // timebase.denom for at in (2, 12))
        out += [b"%d" % value for value in (pid, ppid, started, own, children)] + [name, cwd]
    sys.stdout.buffer.write(b"\0".join(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
