#!/usr/bin/env python3
"""Own a private ADB listener and terminate its server on controller EOF."""
import os
import signal
import socket
import subprocess
import sys


def interrupted(_signum, _frame):
    raise SystemExit(1)


for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(sig, interrupted)

# Reserve the actual listening socket rather than finding a port and racing to bind it.
# Keep a copy open until shutdown so a client cannot start a replacement server
# after an unexpected ADB exit. Never consult the user's default ADB socket.
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    fd = listener.fileno()
    environment = dict(os.environ, ADB_USB="0", ADB_MDNS="0",
                       ADB_MDNS_AUTO_CONNECT="none", ADB_LOCAL_TRANSPORT_MAX_PORT="0")
    for name in ("ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"):
        environment.pop(name, None)
    server = None
    try:
        server = subprocess.Popen([sys.argv[1], "-L", f"acceptfd:{fd}", "server", "nodaemon"],
                                  pass_fds=(fd,), env=environment, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        print(listener.getsockname()[1], flush=True)
        sys.stdin.buffer.read(1)
    finally:
        # Further terminal signals must not interrupt the stop and wait.
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal.SIG_IGN)
        if server is not None and server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=2)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()
