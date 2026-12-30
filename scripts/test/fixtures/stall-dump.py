"""Run a Python test file; past the limit, print every thread's stack and exit.

Usage: stall-dump.py SECONDS FILE [ARGS...]. A suite watchdog only says that the
time is over. The stack names the call that waits.
"""
import faulthandler
from pathlib import Path
import runpy
import sys

limit, sys.argv = float(sys.argv[1]), sys.argv[2:]
sys.path[0] = str(Path(sys.argv[0]).resolve().parent)
faulthandler.dump_traceback_later(limit, exit=True)
runpy.run_path(sys.argv[0], run_name="__main__")
