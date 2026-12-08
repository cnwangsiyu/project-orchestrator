"""Narrow, USB-bound adapter for an already owned iPhone 11 WDA session."""
import http.client
import json
import socket
import subprocess
import sys
import time
import xml.etree.ElementTree as ET


class ReadbackError(Exception):
    pass


class Settings:
    def __init__(self, port, session, width, height):
        self.port = port
        self.session = '/session/' + session
        self.width = width
        self.height = height

    def call(self, route, data=None, system=False):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=4)
        try:
            conn.request('GET' if data is None else 'POST', ('' if system else self.session) + route,
                         json.dumps(data) if data is not None else None, {'Content-Type': 'application/json'})
            response = conn.getresponse()
            raw = response.read(4 * 1024 * 1024 + 1)
            if response.status != 200 or len(raw) > 4 * 1024 * 1024:
                raise ReadbackError('WDA response unavailable')
            value = json.loads(raw)['value']
            if isinstance(value, dict) and value.get('error'):
                raise ReadbackError('WDA rejected action')
            return value
        finally:
            conn.close()

    def source(self):
        nodes = [e.attrib for e in ET.fromstring(self.call('/source')).iter()]
        if any(n.get('type') == 'XCUIElementTypeAlert' and n.get('visible') == 'true' for n in nodes):
            raise ReadbackError('visible system alert blocks calibrated Settings')
        return nodes

    def swipe(self, x0, y0, x1, y1):
        self.call('/wda/dragfromtoforduration', dict(fromX=x0, fromY=y0, toX=x1, toY=y1, duration=0.5))

    def press_home(self):
        self.call('/wda/pressButton', {'name': 'home'})

    def tap(self, row):
        x, y, width, height = (float(row[field]) for field in ('x', 'y', 'width', 'height'))
        if not (width > 0 and height > 0 and 0 <= x < x + width <= self.width and 0 <= y < y + height <= self.height):
            raise ReadbackError('observed control is outside the calibrated display')
        self.call('/wda/tap/0', {'x': x + width / 2, 'y': y + height / 2})

    def root(self):
        self.call('/wda/apps/launch', {'bundleId': 'com.apple.Preferences'})
        for _ in range(5):
            rows = self.source()
            if any(r.get('name') == 'com.apple.settings.airplaneMode' for r in rows):
                return rows
            candidates = [r for r in rows if r.get('type') == 'XCUIElementTypeButton'
                          and r.get('visible') == 'true' and r.get('label') in ('Settings', 'General', 'Back')
                          and float(r.get('x', self.width)) < self.width / 2]
            self.tap(unique(candidates))
        raise ReadbackError('Settings root unavailable')

    def read_radios(self):
        rows = self.root()
        aircraft = setting(rows, 'airplaneMode').get('value')
        radios = {'airplane': {'0': False, '1': True}.get(aircraft)}
        for field, label in (('wifi', 'Wi-Fi'), ('bluetooth', 'Bluetooth')):
            try:
                summary = setting(rows, field).get('label')
                value = {label + ', Off': False, label + ', On': True}.get(summary)
                if value is None:
                    # A connected network or accessory can replace the On label.
                    # Read the actual switch without returning the network name.
                    value = self.switch_value(self.detail_switch(self.root(), field))
                radios[field] = value
            except (ReadbackError, OSError, ValueError, KeyError):
                radios[field] = None
        return radios

    def read_volume(self):
        self.press_home()
        try:
            self.swipe(self.width - 16, 3, self.width - 16, 450)
            rows = self.source()
            volume = unique([r for r in rows if r.get('type') == 'XCUIElementTypeOther' and r.get('name') == 'Volume'])
            value = volume.get('value', '').removesuffix('%')
            return int(value) if value.isdecimal() and 0 <= int(value) <= 100 else None
        finally:
            self.press_home()

    @staticmethod
    def switch(rows, relevant=lambda row: True):
        return unique([row for row in rows if row.get('type') == 'XCUIElementTypeSwitch'
                       and row.get('visible') == 'true' and float(row.get('width', 999)) < 80
                       and relevant(row)])

    @staticmethod
    def switch_value(switch):
        actual = switch.get('value')
        if actual not in ('0', '1'):
            raise ReadbackError('toggle value unverified')
        return actual == '1'

    def detail_switch(self, rows, field):
        self.tap(setting(rows, field))
        rows = self.source()
        label = {'wifi': 'Wi-Fi', 'bluetooth': 'Bluetooth'}[field]
        unique([r for r in rows if r.get('type') == 'XCUIElementTypeNavigationBar' and label in
                (r.get('name'), r.get('label'))])
        return self.switch(rows)

    def set_radio(self, field, target):
        rows = self.root()
        if field == 'airplane':
            item = setting(rows, 'airplaneMode')
            x, y, width, height = (float(item[k]) for k in ('x', 'y', 'width', 'height'))

            def relevant(row):
                rx, ry = float(row['x']), float(row['y'])
                return (x <= rx and y <= ry and rx + float(row['width']) <= x + width
                        and ry + float(row['height']) <= y + height)

            switch = self.switch(rows, relevant)
        else:
            switch = self.detail_switch(rows, field)
        if self.switch_value(switch) is not target:
            self.tap(switch)
            time.sleep(1.5)
        if self.read_radios()[field] is not target:
            raise ReadbackError('radio state mismatch')


def unique(rows):
    if len(rows) != 1:
        raise ReadbackError('calibrated UI control missing or ambiguous')
    return rows[0]


def setting(rows, name):
    return unique([row for row in rows if row.get('name') == 'com.apple.settings.' + name])


def run(target, session, desired, width, height):
    with socket.socket() as reserved:
        reserved.bind(('127.0.0.1', 0))
        port = reserved.getsockname()[1]
    proxy = subprocess.Popen(['iproxy', '-u', target, '-l', '-s', '127.0.0.1', f'{port}:8100'],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        client = Settings(port, session, width, height)
        for _ in range(12):
            if proxy.poll() is not None:
                raise ReadbackError('owned USB WDA forward failed')
            try:
                match = client.call('/window/size')
                break
            except (OSError, http.client.HTTPException):
                time.sleep(0.2)
        else:
            raise ReadbackError('WDA USB endpoint unavailable')
        if (match.get('width'), match.get('height')) != (width, height) or proxy.poll() is not None:
            raise ReadbackError('WDA display differs from calibrated profile')
        before = client.read_radios()
        final = dict(before)
        changed = []
        issue = None
        for field in ('airplane', 'wifi', 'bluetooth'):
            target_value = desired.get(field)
            if isinstance(target_value, bool) and final[field] is not target_value:
                try:
                    client.set_radio(field, target_value)
                    changed.append(field)
                    final = client.read_radios()
                except (ReadbackError, OSError, ValueError, KeyError) as exc:
                    issue = str(exc) if isinstance(exc, ReadbackError) else 'radio operation or readback failed'
                    try:
                        final = client.read_radios()
                    except (ReadbackError, OSError, ValueError, KeyError):
                        final = {name: None for name in final}
                    break
        try:
            final['volume'] = client.read_volume()
        except (ReadbackError, OSError, ValueError, KeyError):
            final['volume'] = None
        print(json.dumps(dict(fields=final, before=before, changed=changed, issue=issue)))
    finally:
        proxy.terminate()
        try:
            proxy.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proxy.kill()
            proxy.wait()


if __name__ == '__main__':
    try:
        run(sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5]))
    except (ReadbackError, OSError, ValueError, KeyError):
        sys.exit('bound WDA readback unavailable')
