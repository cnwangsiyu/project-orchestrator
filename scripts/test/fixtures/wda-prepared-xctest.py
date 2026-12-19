"""Fixture API for the inventory-free XCTest child."""
import asyncio
from dataclasses import dataclass
import logging
import os
import signal
from types import SimpleNamespace


class UserspaceRsdTunnel:
    def __init__(self, *, serial, remotepairing_fallback):
        assert serial == 'FAKEIOS11' and remotepairing_fallback is False
        self.serial = serial

    async def __aenter__(self):
        return SimpleNamespace(udid=self.serial)

    async def __aexit__(self, *_):
        pass


@dataclass
class TestConfig:
    runner_app_info: dict
    runner_app_env: dict


class XCUITestService:
    def __init__(self, rsd):
        self.rsd = rsd

    async def run(self, config):
        bundle = 'com.example.T44WDA.xctrunner'
        assert config.runner_app_info == dict(CFBundleIdentifier=bundle, CFBundleExecutable='WebDriverAgentRunner-Runner',
                                             Path='/var/containers/Bundle/Application/wda/Runner.app',
                                             Container='/var/mobile/Containers/Data/Application/fixture-wda')
        assert config.runner_app_env == dict(USE_PORT='8100', USE_IP='127.0.0.1', WDA_PRODUCT_BUNDLE_IDENTIFIER=bundle)
        cmd = [os.environ['FIXTURE_PMD_DISPATCH'], 'developer', 'dvt', 'xcuitest', '--userspace', '--no-mobdev2',
               '--udid', self.rsd.udid, '--prepared-fixture', bundle]
        child = await asyncio.create_subprocess_exec(*cmd)
        try:
            logging.getLogger(__name__).debug('Launched test runner pid=%d', 201)
            if await child.wait():
                raise RuntimeError('fixture XCTest child failed')
        finally:
            if child.returncode is None:
                child.send_signal(signal.SIGINT)
                await child.wait()
