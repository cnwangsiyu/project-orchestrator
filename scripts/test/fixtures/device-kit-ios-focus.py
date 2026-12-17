"""Fixture for the USB lockdown/BackBoard relay; run the production parser and guard."""
import asyncio
from enum import IntFlag
import json
import os
import plistlib
import struct
import sys
from types import ModuleType, SimpleNamespace


def read():
    with open(os.environ['FIXTURE_STATE']) as file:
        return json.load(file)


def trace(*args):
    with open(os.environ['FIXTURE_TRACE'], 'a') as file:
        print(json.dumps({'tool': 'native-focus', 'args': args}), file=file)


class OsActivityStreamFlag(IntFlag):
    PAYLOAD = 4
    DEBUG = 32
    NO_SENSITIVE = 128
    INFO = 256


class OsTraceService:
    def __init__(self, lockdown):
        self.service = self
        self.pending = b''
        self.last = None
        self.flags = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        trace('closed')

    async def send_plist(self, request):
        assert request == {'Request': 'StartActivity', 'Pid': 99, 'MessageFilter': 65535, 'StreamFlags': 420}
        self.flags = request['StreamFlags']
        trace('StartActivity', 'FAKEIOS11', '99')
        ack = plistlib.dumps({'Status': 'RequestSuccessful' if read().get('nativeFocusMode') != 'refused' else 'Denied'})
        self.pending = struct.pack('<IH', 2, len(ack)) + ack

    async def recvall(self, size):
        while not self.pending:
            state = read()
            mode = state.get('nativeFocusMode')
            if (state.get('iosPID') and mode != 'silent'
                    and (mode != 'info-target' or self.flags & OsActivityStreamFlag.INFO)):
                pid = state['iosPID']
                bundle = os.environ['FIXTURE_BUNDLE']
                if mode == 'disconnected':
                    return b''
                if mode == 'redacted':
                    bundle = '<private>'
                if mode == 'different-bundle':
                    bundle = 'com.apple.springboard'
                if (mode == 'wrong-pid' or mode == 'lost-on-display' and state.get('nativeDisplayRead')
                        or mode == 'alert-transition' and not state.get('wdaNamedAlertClicked')):
                    bundle, pid = 'com.apple.springboard', 150
                focus = '<private>' if mode == 'unparseable' else f'{bundle} ({pid})'
                message = 'Setting foreground application to: ' + focus
                if self.last != message:
                    self.last = message
                    raw = json.dumps({'message': message, 'pid': 99, 'filename': '/usr/libexec/backboardd',
                                      'label': {'category': 'BKEventFocusManager'}}).encode()
                    self.pending = b'\x02' + struct.pack('<I', len(raw)) + raw
                    trace('focus', str(pid))
                    break
            await asyncio.sleep(0.01)
        assert len(self.pending) >= size
        result, self.pending = self.pending[:size], self.pending[size:]
        return result


class Lockdown:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass


async def create_using_usbmux(*, serial, connection_type, autopair):
    assert serial == 'FAKEIOS11' and connection_type == 'USB' and autopair is False
    return Lockdown()


def parse_syslog_entry(raw):
    return json.loads(raw, object_hook=lambda row: SimpleNamespace(**row))


for name, exports in {
    'lockdown': [create_using_usbmux],
    'services': [],
    'services.os_trace': [OsActivityStreamFlag, OsTraceService, parse_syslog_entry],
}.items():
    module = ModuleType('pymobiledevice3.' + name)
    for item in exports:
        setattr(module, item.__name__, item)
    sys.modules[module.__name__] = module
