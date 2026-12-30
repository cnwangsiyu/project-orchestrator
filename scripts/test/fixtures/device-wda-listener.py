"""Contract of the kit's WDA listener probe: real sockets and processes, no phone.

It runs against the real lsof on Darwin, and on Linux against the /proc answer of
linux-wda, so the device suites that use that answer on a devbox stay comparable."""
import importlib.util
import os
from pathlib import Path
import socket
import subprocess
import sys

spec = importlib.util.spec_from_file_location('wda', Path(__file__).parents[2] / 'res/device-wda.py')
wda = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wda)

LISTEN = 'import socket,sys; s=socket.socket(); s.bind(("127.0.0.1",0)); s.listen(); print(s.getsockname()[1],flush=True); sys.stdin.read()'


def child(code):
    return subprocess.Popen([sys.executable, '-c', code], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)


def refused(proxy, port):
    try:
        wda.owns_listener(proxy, port)
    except wda.WdaUnavailable as error:
        return str(error)
    raise SystemExit('a foreign listener was accepted')


owner, other, idle = child(LISTEN), child(LISTEN), child('import sys; sys.stdin.read()')
# A listener outside this process's children, as a stale tunnel would leave it.
outside = child('import subprocess,sys\np=subprocess.Popen([sys.executable,"-c",%r],stdin=subprocess.PIPE)\nsys.stdin.read()\np.stdin.close(); p.wait()' % LISTEN)
own = socket.socket()
closed = socket.socket()
try:
    port, foreign, grandchild = (int(proxy.stdout.readline()) for proxy in (owner, other, outside))
    own.bind(('127.0.0.1', 0)); own.listen()
    closed.bind(('127.0.0.1', 0)); unused = closed.getsockname()[1]
    assert wda.owns_listener(owner, port) is True
    assert wda.owns_listener(idle, unused) is False, 'a bound port without a listener has no owner yet'
    for taken in (foreign, grandchild, own.getsockname()[1]):
        assert refused(idle, taken) == 'WDA USB listener is not the owned iproxy process'
    owner.stdin.close(); owner.wait(timeout=10)
    assert wda.owns_listener(owner, port) is False, 'an exited owner does not own its old port'
    for _ in range(10):
        closing = child(LISTEN)
        port = int(closing.stdout.readline())
        closing.stdin.close()
        # Owned or gone, by the time of the reading; never an unavailable probe.
        assert wda.owns_listener(closing, port) in (True, False)
        closing.wait(timeout=10)
finally:
    own.close(); closed.close()
    for proxy in (owner, other, idle, outside):
        if not proxy.stdin.closed:
            proxy.stdin.close()
        proxy.wait(timeout=10)
print('PASS WDA listener contract on ' + sys.platform)
