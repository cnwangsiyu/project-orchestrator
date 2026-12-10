"""Measure a suite's child CPU and peak RSS without changing its exit status."""
import json
import os
import signal
import subprocess
import sys
import time

if sys.argv[1:] in (['--help'], ['-h'], []):
    print('Usage: suite-measure.py COMMAND [ARGS...]  (runs COMMAND, reports CPU and peak RSS; internal suite helper)')
    sys.exit(0)
started = time.monotonic()
with subprocess.Popen(sys.argv[1:]) as child:
    def forward(signum, _frame):
        if child.returncode is None:
            try:
                if hasattr(os, 'waitid'):
                    os.kill(child.pid, signum)
                else:
                    child.send_signal(signum)
            except ProcessLookupError:
                pass
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, forward)
    # Keep the PID waitable until forwarding is disabled, so it cannot be reused.
    try:
        if hasattr(os, 'waitid'):
            os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
            for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
                signal.signal(signum, signal.SIG_IGN)
        _, status, usage = os.wait4(child.pid, 0)
        child.returncode = os.waitstatus_to_exitcode(status)
    except ChildProcessError:
        # On Darwin, Popen's signal forwarding may already have reaped a child
        # that exited concurrently. Preserve its known status without a sample.
        usage = None
        if child.returncode is None:
            raise
if usage is not None:
    print('\nSUITE_USAGE_JSON=' + json.dumps({
        'peakRssBytes': int(usage.ru_maxrss * (1 if sys.platform == 'darwin' else 1024)),
        'cpuCores': (usage.ru_utime + usage.ru_stime) / (time.monotonic() - started),
    }), flush=True)
sys.exit(child.returncode if child.returncode >= 0 else 128-child.returncode)
