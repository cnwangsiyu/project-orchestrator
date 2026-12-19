"""Internal prepared WDA launcher, run with pymobiledevice3's Python."""
import asyncio
import json
import logging
import os
import sys

from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel
from pymobiledevice3.services.dvt.testmanaged.xcuitest import TestConfig, XCUITestService


class LaunchReadback(logging.Handler):
    def __init__(self, pid_fd):
        super().__init__()
        self.pid_fd = pid_fd

    def emit(self, record):
        if record.msg == 'Launched test runner pid=%d' and record.args[0] > 0:
            os.write(self.pid_fd, f'WDA_XCTEST_PID {record.args[0]}\n'.encode('ascii'))
            print('WDA_XCTEST_LAUNCHED', file=sys.stderr, flush=True)


async def run(target, runner, pid_fd):
    logger = logging.getLogger('pymobiledevice3.services.dvt.testmanaged.xcuitest')
    logger.addHandler(LaunchReadback(pid_fd))
    logger.setLevel(logging.DEBUG)
    logger.propagate = False
    async with UserspaceRsdTunnel(serial=target, remotepairing_fallback=False) as rsd:
        if rsd.udid != target:
            raise RuntimeError('XCTest tunnel device identity mismatch')
        # create_for() would make another InstallationProxy lookup with the app
        # foreground. Use only the fields verified by wda-prepare instead.
        config = TestConfig(runner_app_info=runner, runner_app_env={
            'USE_PORT': '8100', 'USE_IP': '127.0.0.1', 'WDA_PRODUCT_BUNDLE_IDENTIFIER': runner['CFBundleIdentifier'],
        })
        await XCUITestService(rsd).run(config)


if __name__ == '__main__':
    try:
        asyncio.run(run(sys.argv[1], json.loads(sys.argv[2]), int(sys.argv[3])))
    except KeyboardInterrupt:
        pass
