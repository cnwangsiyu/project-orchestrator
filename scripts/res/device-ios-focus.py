"""Relay only live BackBoard input-focus changes; never emit raw device logs."""
import asyncio
import json
import os
import plistlib
import re
import struct
import sys

from pymobiledevice3.lockdown import create_using_usbmux
from pymobiledevice3.services.os_trace import OsActivityStreamFlag, OsTraceService, parse_syslog_entry

focus_prefix = 'Setting foreground application to:'
focus_sender = '[BKEventFocusManager] '
focus_record = re.compile(r'([A-Za-z0-9.-]+|<private>)\s+\(([1-9][0-9]*)\)')


def emit(**row):
    print(json.dumps(row), flush=True)


async def start_relay(service, pid):
    # The public syslog iterator yields only after the first record. Wait for
    # the StartActivity acknowledgement itself so launch cannot race arming.
    # Include info/debug from this PID only. Keep the live-only subscription
    # and device-side redaction; the host receives only typed focus evidence.
    flags = (OsActivityStreamFlag.NO_SENSITIVE | OsActivityStreamFlag.PAYLOAD
             | OsActivityStreamFlag.INFO | OsActivityStreamFlag.DEBUG)
    await service.send_plist({'Request': 'StartActivity', 'Pid': pid, 'MessageFilter': 0xffff,
                              'StreamFlags': int(flags)})
    size_bytes, = struct.unpack('<I', await service.recvall(4))
    if not 1 <= size_bytes <= 4:
        raise ValueError('invalid trace acknowledgement size')
    size = int.from_bytes(await service.recvall(size_bytes), 'little')
    if not 1 <= size <= 65536 or plistlib.loads(await service.recvall(size)).get('Status') != 'RequestSuccessful':
        raise ValueError('trace subscription refused')


async def relay(serial, pid):
    async with await create_using_usbmux(serial=serial, connection_type='USB', autopair=False) as lockdown:
        async with OsTraceService(lockdown) as trace:
            stream = trace.service
            await asyncio.wait_for(start_relay(stream, pid), 5)
            emit(event='ready')
            seen = set()

            def diagnostic(stage):
                if stage not in seen:
                    seen.add(stage)
                    emit(event='diagnostic', stage=stage)

            while True:
                if await stream.recvall(1) != b'\x02':
                    raise ValueError('trace stream lost framing')
                size, = struct.unpack('<I', await stream.recvall(4))
                if not 1 <= size <= 65536:
                    raise ValueError('invalid trace record size')
                payload = await stream.recvall(size)
                diagnostic('record')
                try:
                    row = parse_syslog_entry(payload)
                except Exception:
                    # Do not continue certifying focus after an undecodable record.
                    diagnostic('decode-failed')
                    raise
                if row.pid != pid or os.path.basename(row.filename) != 'backboardd':
                    continue
                diagnostic('backboard')
                message = row.message
                if message.startswith(focus_sender):
                    message = message[len(focus_sender):]
                elif getattr(row.label, 'category', None) != 'BKEventFocusManager':
                    continue
                diagnostic('focus-manager')
                if not message.startswith(focus_prefix):
                    continue
                diagnostic('focus-message')
                match = focus_record.fullmatch(message[len(focus_prefix):].strip())
                emit(event='focus', pid=int(match[2]) if match else None,
                     bundle=match[1] if match and match[1] != '<private>' else None)


async def main():
    stream = asyncio.StreamReader(limit=64)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(stream), sys.stdin.buffer)
    observer = asyncio.create_task(relay(sys.argv[1], int(sys.argv[2])))
    close = asyncio.create_task(stream.read(1))
    done, _ = await asyncio.wait({observer, close}, return_when=asyncio.FIRST_COMPLETED)
    if observer in done:
        await observer
        raise ValueError('trace stream ended')
    observer.cancel()
    await asyncio.gather(observer, return_exceptions=True)


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except Exception:
        # Pairing/transport errors and unrelated device messages stay private.
        sys.exit(1)
