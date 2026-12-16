"""Model WDA response latency without sleeping through production timeouts."""
import http.client
import os
from pathlib import Path
import runpy
import socket
import subprocess  # Capture the real monotonic clock for subprocess waits.
import sys
import time


if os.environ.get('FIXTURE_STATE'):
    if sys.platform == 'linux':
        # Keep the real listener ownership check, using /proc instead of lsof.
        runpy.run_path(str(Path(__file__).resolve().parents[1] / 'linux-wda' / 'sitecustomize.py'))

    native_sleep = time.sleep
    elapsed = 0.0

    def sleep(seconds):
        # Give the real proxy and XCTest children time to start and finish.
        native_sleep(seconds)
        global elapsed
        elapsed += seconds

    class FixtureConnection(http.client.HTTPConnection):
        def getresponse(self):
            global elapsed
            response = super().getresponse()
            latency = response.getheader('X-Fixture-WDA-Latency-Ms') if self.host == '127.0.0.1' else None
            if latency is None:
                return response
            seconds = float('inf') if latency == 'hang' else int(latency) / 1000
            elapsed += min(seconds, self.timeout)
            if seconds > self.timeout:
                response.close()
                raise socket.timeout('simulated WDA response timeout')
            return response

    # Only this fixture's Python helpers see the virtual clock. Socket I/O,
    # subprocess waits (subprocess is imported above) and JS watchdogs stay real.
    time.monotonic = lambda: elapsed
    time.sleep = sleep
    http.client.HTTPConnection = FixtureConnection
