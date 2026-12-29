# Embedded in the remote run supervisor, after the shared Python header.
#
# Files written in a burst stay in memory until the kernel flushes them 30 s later in one piece. That fills
# the disk queue, and every commit of every other job on the host waits behind it. This thread writes the new
# files of its own run back earlier, in small chunks, at a rate that leaves the disk room for others. All runs
# on a host take turns through one lock per disk, so the rate is a host limit. Commands never wait for any of
# this: a run that cannot get its turn leaves the files to the kernel, as before.
import ctypes as wb_ctypes, fcntl as wb_fcntl, stat as wb_stat, threading as wb_threading

WRITE_BACK_RATE = 120*1048576     # Bytes per second for all runs on one disk; the devbox disks stop near 190 MB/s.
WRITE_BACK_CHUNK = 8*1048576
WRITE_BACK_FILES = 256            # Open files per chunk.
WRITE_BACK_DIRTY = 64*1048576     # Leave smaller amounts on the host to the kernel.
WRITE_BACK_SETTLED = 3            # Skip files changed in the last seconds; many are temporary or still growing.
WRITE_BACK_AGE = 30               # The kernel flushes anything older by itself.
WRITE_BACK_WAIT = 10              # Longest wait for a turn.
WRITE_BACK_PAUSE = 10             # Longest pause after a scan. New files must be found before WRITE_BACK_AGE.
WRITE_BACK_GAP = 0.01             # Time between two chunks in which another run can take the lock.


def wb_sync(fd, offset, length, wait):
    libc = wb_ctypes.CDLL(None, use_errno=True)
    call = libc.sync_file_range
    call.argtypes = [wb_ctypes.c_int, wb_ctypes.c_int64, wb_ctypes.c_int64, wb_ctypes.c_uint]
    call(fd, offset, length, 7 if wait else 2)  # WAIT_BEFORE | WRITE | WAIT_AFTER, or WRITE only.


def wb_dirty():
    for line in open('/proc/meminfo'):
        if line.startswith('Dirty:'): return int(line.split()[1])*1024
    return 0


def wb_changed(root, since, until):
    """Yield (path, size) for regular files under root whose last change is in the interval. A directory that
    has not changed for a while has no new files, so its files are not inspected."""
    pending = [str(root)]
    device = os.lstat(root).st_dev
    while pending:
        directory = pending.pop()
        try:
            recent = os.lstat(directory).st_mtime >= since-60
            with os.scandir(directory) as entries:
                for entry in entries:
                    if entry.is_dir(follow_symlinks=False): pending.append(entry.path)
                    elif recent and entry.is_file(follow_symlinks=False):
                        info = entry.stat(follow_symlinks=False)
                        if info.st_dev == device and since < info.st_ctime <= until and info.st_size:
                            yield entry.path, info.st_size
        except OSError: continue  # Removed or unreadable.


def wb_chunks(files):
    """Group whole small files and split large ones."""
    chunk = []; size = 0
    for path, total in files:
        for offset in range(0, total, WRITE_BACK_CHUNK):
            length = min(WRITE_BACK_CHUNK, total-offset)
            chunk.append((path, offset, length)); size += length
            if size >= WRITE_BACK_CHUNK or len(chunk) >= WRITE_BACK_FILES:
                yield chunk, size
                chunk = []; size = 0
    if chunk: yield chunk, size


class WriteBack(wb_threading.Thread):
    def __init__(self, root, paths, sync=wb_sync, dirty=wb_dirty):
        super().__init__(daemon=True)
        self.sync, self.dirty = sync, dirty
        self.stopping = wb_threading.Event()
        self.stats = dict(limitBytesPerSec=WRITE_BACK_RATE, flushedBytes=0, chunks=0, waitSec=0.0,
                          longestWaitSec=0.0, skippedBytes=0, scanSec=0.0,
                          # Without these, "nothing to do" and "never looked" have the same receipt.
                          checks=0, scans=0, longestScanSec=0.0, peakDirtyBytes=0)
        self.directory = pathlib.Path(root)/'write-back'
        self.directory.mkdir(mode=0o700, exist_ok=True)
        self.paths = [pathlib.Path(path) for path in paths]
        self.since = time.time()

    def run(self):
        pause = 2
        try:
            while not self.stopping.wait(pause):
                dirty = self.dirty()
                self.stats['checks'] += 1
                self.stats['peakDirtyBytes'] = max(self.stats['peakDirtyBytes'], dirty)
                if dirty < WRITE_BACK_DIRTY: continue
                pause = min(WRITE_BACK_PAUSE, max(2, 5*self.scan()))
        except Exception as error:  # Never fail a run over this.
            self.stats['error'] = type(error).__name__+': '+str(error)

    def scan(self):
        until = time.time()-WRITE_BACK_SETTLED
        since = max(self.since, until-WRITE_BACK_AGE)
        if until <= since: return 0
        self.since = until
        spent = 0
        for path in self.paths:
            started = time.monotonic()
            files = list(wb_changed(path, since, until))
            spent += time.monotonic()-started
            if not files: continue
            with open(self.directory/(str(os.lstat(path).st_dev)+'.lock'), 'a') as lock:
                for chunk, size in wb_chunks(files):
                    if self.stopping.is_set(): break
                    self.turn(lock, chunk, size)
        self.stats['scans'] += 1
        self.stats['scanSec'] += spent
        self.stats['longestScanSec'] = max(self.stats['longestScanSec'], spent)
        return spent

    def waited(self, asked):
        now = time.monotonic()
        self.stats['waitSec'] += now-asked
        self.stats['longestWaitSec'] = max(self.stats['longestWaitSec'], now-asked)
        return now

    def turn(self, lock, chunk, size):
        asked = time.monotonic()
        while True:
            # The kernel releases the lock of a process that died.
            try: wb_fcntl.flock(lock, wb_fcntl.LOCK_EX | wb_fcntl.LOCK_NB); break
            except BlockingIOError:
                if time.monotonic()-asked >= WRITE_BACK_WAIT or self.stopping.is_set():
                    self.waited(asked)
                    self.stats['skippedBytes'] += size
                    return
                time.sleep(WRITE_BACK_GAP/2)
        started = self.waited(asked)
        try:
            opened = []
            try:
                for path, offset, length in chunk:
                    try: fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    except OSError: continue
                    opened.append((fd, offset, length))
                    if wb_stat.S_ISREG(os.fstat(fd).st_mode): self.sync(fd, offset, length, False)
                for fd, offset, length in opened: self.sync(fd, offset, length, True)
            finally:
                for fd, _, _ in opened: os.close(fd)
            self.stats['flushedBytes'] += size
            self.stats['chunks'] += 1
            self.stopping.wait(max(0, size/WRITE_BACK_RATE-WRITE_BACK_GAP-(time.monotonic()-started)))
        finally: wb_fcntl.flock(lock, wb_fcntl.LOCK_UN)
        time.sleep(WRITE_BACK_GAP)

    def close(self):
        self.stopping.set()
        if self.is_alive(): self.join(1)
        return {key: round(value, 3) if isinstance(value, float) else value for key, value in self.stats.items()}


def write_back_line(stats):
    mb = lambda name: str(round(stats[name]/1048576))+' MB'
    return ('devbox-run: paced write-back: host limit '+mb('limitBytesPerSec')+'/s, wrote '+mb('flushedBytes')+' early in '
            +str(stats['chunks'])+' chunks, waited '+str(round(stats['waitSec'], 1))+' s for other runs (longest '
            +str(round(stats['longestWaitSec'], 1))+' s, the command did not wait), left '+mb('skippedBytes')+' to the kernel'
            +('; stopped: '+stats['error'] if stats.get('error') else ''))
