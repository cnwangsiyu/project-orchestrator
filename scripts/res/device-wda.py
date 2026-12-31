"""Narrow, USB-bound adapter for a registered WDA runner and calibrated display."""
from contextlib import contextmanager
import base64
import hashlib
import math
import http.client
import json
import re
import socket
import subprocess
import sys
import time
import xml.etree.ElementTree as ET

# The kit embeds the alert policy before this source. Direct CLI invocation
# must load the same companion without depending on cwd or Python's sys.path.
if '__file__' in globals():
    from pathlib import Path
    from runpy import run_path
    if 'classify_alert' not in globals():
        _alert_policy = run_path(str(Path(__file__).resolve().with_name('device-wda-alerts.py')))
        classify_alert = _alert_policy['classify_alert']
        blocked_kind = _alert_policy['blocked_kind']
        exact_permission_kind = _alert_policy['exact_permission_kind']
        test_prompt_block = _alert_policy['test_prompt_block']
        test_prompt_button = _alert_policy['test_prompt_button']
        promo_prompt = _alert_policy['promo_prompt']
        foreign_permission_title = _alert_policy['foreign_permission_title']
        exact_location_title = _alert_policy['exact_location_title']
        broad_grants = _alert_policy['broad_grants']
        precise_off = _alert_policy['precise_off']
        permission_denials = _alert_policy['permission_denials']
        tracking_denials = _alert_policy['tracking_denials']
    if 'owned_tree' not in globals():
        _tree_policy = run_path(str(Path(__file__).resolve().with_name('device-interaction.py')))
        owned_tree = _tree_policy['owned_tree']


class ReadbackError(Exception):
    def __init__(self, reason, reason_code=None, *, last_readback=None):
        super().__init__(reason)
        self.reason_code = reason_code
        self.last_readback = last_readback


class WdaUnavailable(ReadbackError):
    pass


class RunnerMismatch(WdaUnavailable):
    pass


class SessionFailure(WdaUnavailable):
    def __init__(self, status, stage, reason, **details):
        details.setdefault('reasonCode', status)
        self.result = dict(status=status, stage=stage, reason=reason, **details)


class InvalidSession(ReadbackError):
    pass


class ControlUnresolved(ReadbackError):
    pass


class TapRefused(ReadbackError):
    def __init__(self, status, **details):
        self.result = dict(status=status, **details)


no_alert = object()
coordinate_tap_route = '/wda/tap'
raw_tap_route = '/wda/tapRaw'
no_idle_settings = {'waitForIdleTimeout': 0, 'animationCoolOffTimeout': 0}


def idle_settings_verified(settings):
    return all(type(settings.get(key)) in (int, float) and settings[key] == value
               for key, value in no_idle_settings.items())


class BoundWda:
    strict_session = False

    def __init__(self, proxy, port, session, width, height):
        self.proxy = proxy
        self.port = port
        self.session_id = session
        self.session = '/session/' + session
        self.width = width
        self.height = height
        self.readiness = dict(runnerStatusMs=[])

    def call(self, route, data=None, *, no_alert_ok=False, timeout=4):
        return self.request(self.session + route, data, bound=self.strict_session, no_alert_ok=no_alert_ok, timeout=timeout)

    def read_source(self):
        # Retry only the read. Never replay taps or other mutations after timeout.
        deadline = time.monotonic() + 8
        attempts = []
        for attempt in range(2):
            started = time.monotonic()
            remaining = deadline - started
            try:
                if remaining <= 0:
                    raise TimeoutError()
                value = self.request(self.session + '/source', bound=self.strict_session,
                                     timeout=min(4, remaining))
                if time.monotonic() > deadline:
                    raise TimeoutError()
                attempts.append(dict(durationMs=round((time.monotonic() - started) * 1000)))
                self.readiness['sourceAttempts'] = attempts
                return value
            except (OSError, http.client.HTTPException) as error:
                failure = readback_failure(error, 'source-readback')
                attempts.append(dict(durationMs=round((time.monotonic() - started) * 1000),
                                     reasonCode=failure['reasonCode']))
                if attempt == 0 and time.monotonic() < deadline:
                    continue
                raise ReadbackError('WDA source readback unavailable', failure['reasonCode'],
                                    last_readback=dict(failure, sourceAttempts=attempts)) from None

    def request(self, route, data=None, *, bound=False, no_alert_ok=False, detect_unsupported=False,
                envelope=False, max_bytes=4 * 1024 * 1024, timeout=4):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=timeout)
        try:
            conn.connect()
            if self.proxy.poll() is not None:
                raise ReadbackError('owned USB WDA forward exited')
            conn.request('GET' if data is None else 'POST', route,
                         json.dumps(data) if data is not None else None, {'Content-Type': 'application/json'})
            response = conn.getresponse()
            raw = response.read(max_bytes + 1)
            if len(raw) > max_bytes:
                raise ReadbackError('WDA response exceeds the readback limit', 'WDA_RESPONSE_TOO_LARGE')
            try:
                payload = json.loads(raw)
                value = payload['value']
            except (ValueError, KeyError, TypeError):
                raise ReadbackError('WDA response is not a valid result envelope', 'WDA_INVALID_RESPONSE') from None
            error = value.get('error') if isinstance(value, dict) else None
            if error == 'invalid session id':
                raise InvalidSession('WDA session is no longer active')
            if detect_unsupported and response.status == 404 and error == 'unknown command':
                raise ReadbackError('WDA route is not implemented', 'WDA_UNKNOWN_COMMAND')
            if bound and payload.get('sessionId') != self.session_id:
                raise InvalidSession('WDA session changed')
            if no_alert_ok and response.status == 404 and error == 'no such alert':
                return no_alert
            if response.status != 200 or error:
                raise ReadbackError('WDA rejected action', 'WDA_HTTP_' + str(response.status))
            return payload if envelope else value
        except (socket.timeout, TimeoutError) as error:
            # Name the read: WDA may still be working on it after we leave.
            error.endpoint = route.removeprefix(self.session)
            raise
        finally:
            conn.close()

    def go_home(self):
        """Reach the Home Screen, proven by the active app; return whether it did.

        The home button, HID and swipe routes did nothing on an iPhone 11 (iOS
        18.5). SpringBoard is also the active app under Control Centre, so it
        only proves Home when another app was in front just before.
        """
        def active():
            return [app.get('bundleId') for app in self.call('/wda/apps/list')]

        if active() in ([], ['com.apple.springboard']):
            return False
        self.request('/wda/homescreen', {})  # WDA serves this route without a session.
        for _ in range(10):
            if active() == ['com.apple.springboard']:
                return True
            time.sleep(0.2)
        return False

    def verify_runner(self, bundle, marker=None, *, timeout=4):
        try:
            status = self.request('/status', envelope=True, timeout=timeout)
            build = status['value']['build']
            identifiers = [(field, build[field]) for field in ('bundleId', 'bundleIdentifier', 'productBundleIdentifier')
                           if field in build] if isinstance(build, dict) else []
        except (ReadbackError, ValueError, KeyError, TypeError) as exc:
            raise WdaUnavailable('WDA runner identity unavailable', getattr(exc, 'reason_code', None) or 'WDA_INVALID_STATUS') from None
        if (not identifiers or any(identifier != (marker if marker and field == 'productBundleIdentifier' else bundle)
                                   for field, identifier in identifiers)
                or marker and (build.get('productBundleIdentifier') != marker
                               or not re.fullmatch(r'16(?:\.\d+){1,2}', status['value'].get('os', {}).get('version', '')))):
            raise RunnerMismatch('WDA status does not match the registered runner bundle')
        return status


class Settings(BoundWda):
    app = 'com.apple.Preferences'
    # WDA reports SpringBoard as active while Control Centre covers any app.
    springboard = 'com.apple.springboard'

    def source(self, timeout=9):
        # Long Settings lists and Control Centre can take over four seconds.
        nodes = [e.attrib for e in ET.fromstring(self.call('/source', timeout=timeout)).iter()]
        if any(n.get('type') == 'XCUIElementTypeAlert' and n.get('visible') == 'true' for n in nodes):
            raise ReadbackError('visible system alert blocks calibrated Settings')
        return nodes

    def settled(self, read, seconds=6):
        # A page that is still sliding in lists its controls as not visible.
        # Reread until the wanted one is visible; never accept a hidden one.
        deadline = time.monotonic() + seconds
        while True:
            rows = self.source()
            try:
                return read(rows)
            except ControlUnresolved:
                if time.monotonic() >= deadline:
                    raise
            time.sleep(0.25)

    def active_bundle(self, timeout=4):
        info = self.call('/wda/activeAppInfo', timeout=timeout)
        return info.get('bundleId') if isinstance(info, dict) else None

    def close_control_center(self, seconds=9):
        """Prove Control Centre closed, with Settings in front.

        WDA's Home press had no effect on the iPhone 11 (iOS 18.5), so do not rely
        on it; bringing an app forward closes Control Centre. A second read
        outlasts the closing animation.
        """
        deadline = time.monotonic() + seconds
        proofs = 0
        while True:
            try:
                if not proofs:
                    self.call('/wda/apps/launch', {'bundleId': self.app}, timeout=max(0.5, deadline - time.monotonic()))
                proofs = proofs + 1 if self.active_bundle(max(0.5, min(4, deadline - time.monotonic()))) == self.app else 0
                if proofs == 2:
                    return
            except InvalidSession:
                raise
            except (ReadbackError, OSError, http.client.HTTPException):
                proofs = 0
            if self.proxy.poll() is not None or time.monotonic() >= deadline:
                raise ReadbackError('Control Centre could not be verified closed')
            time.sleep(0.4)

    def leave(self):
        """Close Control Centre from any state, then hide Settings' network list."""
        try:
            self.close_control_center()
        except (ReadbackError, OSError, http.client.HTTPException):
            return dict(controlCenter='UNVERIFIED', leftOn='UNVERIFIED')
        try:
            home = self.go_home()
        except (ReadbackError, OSError, http.client.HTTPException):
            home = False
        return dict(controlCenter='closed', leftOn='home' if home else 'UNVERIFIED')

    def swipe(self, x0, y0, x1, y1):
        self.call('/wda/dragfromtoforduration', dict(fromX=x0, fromY=y0, toX=x1, toY=y1, duration=0.5))

    def tap(self, row):
        x, y, width, height = (float(row[field]) for field in ('x', 'y', 'width', 'height'))
        if not (width > 0 and height > 0 and 0 <= x < x + width <= self.width and 0 <= y < y + height <= self.height):
            raise ReadbackError('observed control is outside the calibrated display')
        self.call(coordinate_tap_route, {'x': x + width / 2, 'y': y + height / 2})

    def root(self):
        # Settings reopens on its last page, at its last scroll position.
        self.call('/wda/apps/launch', {'bundleId': self.app})
        for _ in range(8):
            rows = self.source()
            if any(r.get('name') == 'com.apple.settings.airplaneMode' and r.get('visible') == 'true' for r in rows):
                return rows
            bars = [r for r in rows if r.get('type') == 'XCUIElementTypeNavigationBar' and r.get('visible') == 'true']
            back = [r for r in rows if len(bars) == 1 and self.is_back(r, bars[0])]
            if len(back) == 1:
                self.tap(back[0])
            elif len(bars) == 1 and not back and bars[0].get('name') == 'Settings':
                self.swipe(self.width / 2, self.height * 0.35, self.width / 2, self.height * 0.85)
            else:
                time.sleep(0.25)
        raise ReadbackError('Settings root unavailable')

    @staticmethod
    def is_back(row, bar):
        if (row.get('type') != 'XCUIElementTypeButton' or row.get('visible') != 'true'
                or row.get('label') in ('Cancel', 'Close', 'Done', 'Edit')):
            return False
        x, y, height = (float(row.get(field, -1)) for field in ('x', 'y', 'height'))
        top = float(bar['y'])
        return 0 <= x <= 24 and top <= y and y + height <= top + float(bar['height'])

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

    def read_control_center(self):
        """Read volume, plus the status bar's Wi-Fi bars as positive evidence."""
        # Dragging over an open Control Centre would start editing its layout.
        self.close_control_center(4)
        self.swipe(self.width - 16, 3, self.width - 16, 450)
        if self.active_bundle() != self.springboard:
            raise ReadbackError('Control Centre did not open')
        rows = self.source()
        others = [r for r in rows if r.get('type') == 'XCUIElementTypeOther']
        # The name depends on the page that the drag stopped at.
        levels = {r.get('value', '').removesuffix('%') for r in others if r.get('name') in ('Volume', 'cc-volume-slider')}
        value = levels.pop() if len(levels) == 1 else ''
        volume = int(value) if value.isdecimal() and 0 <= int(value) <= 100 else None
        # Bars mean a joined network, so the radio is on. Their absence proves nothing.
        joined = any(r.get('visible') == 'true' and re.fullmatch(r'[1-3] of 3 Wi-Fi bars', r.get('name', '')) for r in others)
        return volume, joined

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
        label = {'wifi': 'Wi-Fi', 'bluetooth': 'Bluetooth'}[field]

        def read(page):
            unique([r for r in page if r.get('type') == 'XCUIElementTypeNavigationBar' and label in
                    (r.get('name'), r.get('label'))])
            return self.switch(page)

        return self.settled(read)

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
        raise ControlUnresolved('calibrated UI control missing or ambiguous')
    return rows[0]


def setting(rows, name):
    return unique([row for row in rows if row.get('name') == 'com.apple.settings.' + name])


def owns_listener(proxy, port):
    # Inspect every listener on this port, not only sockets attributed to iproxy.
    try:
        result = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', f'-iTCP:{port}', '-sTCP:LISTEN', '-t', '+w'],
                                capture_output=True, timeout=2)
    except (OSError, subprocess.TimeoutExpired):
        raise WdaUnavailable('WDA USB listener ownership unavailable') from None
    rows = result.stdout.splitlines()
    if result.returncode == 1 and not rows and not result.stderr:
        return False
    if result.returncode != 0 or result.stderr or not rows:
        raise WdaUnavailable('WDA USB listener ownership unavailable')
    if set(rows) != {str(proxy.pid).encode('ascii')}:
        raise WdaUnavailable('WDA USB listener is not the owned iproxy process')
    return proxy.poll() is None


def wait_runner_status(client, runner, marker=None):
    phase = 'runner-status'
    deadline = time.monotonic() + 20
    timed_out = False
    for attempt in range(3):
        if client.proxy.poll() is not None:
            raise ReadbackError('owned USB WDA forward exited', 'WDA_FORWARD_EXITED')
        started = time.monotonic()
        # A busy runner may need more than four seconds for a single reply.
        # Give the next GET the remaining budget instead of repeating 4s reads.
        timeout = min(deadline - started, 20 if timed_out else 4)
        try:
            if timeout <= 0:
                raise TimeoutError('WDA runner status deadline elapsed')
            try:
                status = client.verify_runner(runner, marker, timeout=timeout) if marker else client.verify_runner(runner, timeout=timeout)
            finally:
                client.readiness['runnerStatusMs'].append(round((time.monotonic() - started) * 1000))
            if time.monotonic() > deadline:
                raise TimeoutError('WDA runner status deadline elapsed')
            return status
        except (OSError, http.client.HTTPException) as error:
            last = readback_failure(error, phase)
            timed_out |= last['reasonCode'] == 'ENDPOINT_TIMEOUT'
            pause = (attempt + 1) * 0.25
            if attempt == 2 or time.monotonic() + pause >= deadline:
                reason, code = ('WDA runner identity readback timed out', 'WDA_RUNNER_STATUS_TIMEOUT') if timed_out else (
                    'WDA runner status endpoint did not respond', 'WDA_RUNNER_STATUS_UNREACHABLE')
                raise ReadbackError(reason, code, last_readback=dict(last, **client.readiness)) from None
            time.sleep(pause)


class CalibrationFailure(ReadbackError):
    stage = 'display-calibration'


def verify_portrait(client):
    # /orientation conflates upside-down and upright. /rotation reads the
    # active app's interface rotation without taking an element snapshot.
    try:
        rotation = client.call('/rotation')
    except InvalidSession:
        raise
    except (ReadbackError, OSError, http.client.HTTPException) as error:
        raise CalibrationFailure('WDA could not verify display rotation', 'WDA_ROTATION_UNVERIFIED',
                                 last_readback=readback_failure(error, 'display-calibration')) from None
    if (not isinstance(rotation, dict) or any(type(rotation.get(axis)) is not int for axis in 'xyz')):
        raise CalibrationFailure('WDA returned invalid display rotation', 'WDA_ROTATION_UNVERIFIED')
    if any(rotation[axis] != 0 for axis in 'xyz'):
        raise CalibrationFailure('WDA coordinates require upright portrait', 'WDA_VIEWPORT_MISMATCH')


def calibrate_display(client, native_display=None):
    started = time.monotonic()
    if native_display is not None:
        scale = native_display['scale']
        pixels = native_display['pixels']
        if pixels != [client.width * scale, client.height * scale]:
            raise CalibrationFailure('Native display dimensions differ from calibrated profile', 'WDA_VIEWPORT_MISMATCH')
        verify_portrait(client)
        client.readiness.update(calibrationMs=round((time.monotonic() - started) * 1000),
                                calibrationSource='dvt-display', viewport=[client.width, client.height],
                                nativePixels=pixels, displayScale=scale, nativeCaptureMs=native_display['captureMs'],
                                rotation='upright-portrait')
        return
    deadline = started + 12
    attempts = []
    for attempt in range(3):
        begin = time.monotonic()
        try:
            # WDA may still be serving a slow geometry request after the caller
            # times out. Don't keep queuing new requests behind it every 4s.
            remaining = deadline - begin
            if remaining <= 0:
                raise TimeoutError()
            match = client.request(client.session + '/window/size', bound=client.strict_session,
                                   max_bytes=16384, timeout=remaining)
            if time.monotonic() > deadline:
                raise TimeoutError()
        except InvalidSession:
            raise
        except (ReadbackError, OSError, http.client.HTTPException) as error:
            attempts.append(round((time.monotonic() - begin) * 1000))
            last = readback_failure(error, CalibrationFailure.stage)
            code = last['reasonCode']
            remaining = deadline - time.monotonic()
            if code in ('ENDPOINT_UNREACHABLE', 'WDA_HTTP_PROTOCOL_ERROR') and attempt < 2 and remaining > 0.25:
                time.sleep(0.25)
                continue
            reason, code = {
                'ENDPOINT_TIMEOUT': ('WDA display calibration timed out', 'WDA_CALIBRATION_TIMEOUT'),
                'ENDPOINT_UNREACHABLE': ('WDA display endpoint did not respond', 'WDA_CALIBRATION_UNREACHABLE'),
                'WDA_HTTP_PROTOCOL_ERROR': ('WDA display endpoint returned an invalid HTTP response', 'WDA_CALIBRATION_UNREACHABLE'),
            }.get(code, ('WDA display calibration could not be verified', code))
            raise CalibrationFailure(reason, code, last_readback=dict(last, **client.readiness,
                                                                       calibrationAttemptsMs=attempts)) from None
        if not isinstance(match, dict) or any(type(match.get(field)) is not int for field in ('width', 'height')):
            raise CalibrationFailure('WDA returned invalid display dimensions', 'INVALID_WDA_RESPONSE')
        if (match['width'], match['height']) != (client.width, client.height):
            raise CalibrationFailure('WDA display differs from calibrated profile', 'WDA_VIEWPORT_MISMATCH')
        client.readiness['calibrationMs'] = round((time.monotonic() - started) * 1000)
        return


@contextmanager
def usb_wda(client_type, target, session, width, height, *, calibrate=True, runner=None, runner_marker=None, bootstrap=False, tool_lookup=None):
    with socket.socket() as reserved:
        reserved.bind(('127.0.0.1', 0))
        port = reserved.getsockname()[1]
    proxy_tool = 'iproxy'
    if tool_lookup:
        lookup = subprocess.run(['/bin/bash', '-c', tool_lookup + '\nres_device_tool iproxy'],
                                capture_output=True, text=True, timeout=2)
        if lookup.returncode != 0 or not lookup.stdout.strip():
            raise WdaUnavailable('iproxy is not installed or executable on the device host', 'HOST_TOOL_MISSING')
        proxy_tool = lookup.stdout.strip()
    proxy = subprocess.Popen([proxy_tool, '-u', target, '-l', '-s', '127.0.0.1', f'{port}:8100'],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        client = client_type(proxy, port, session, width, height)
        for _ in range(12):
            if proxy.poll() is not None:
                raise ReadbackError('owned USB WDA forward failed')
            if owns_listener(proxy, port):
                break
            time.sleep(0.2)
        else:
            raise ReadbackError('WDA USB endpoint unavailable')
        if not bootstrap and runner is not None:
            try:
                wait_runner_status(client, runner, runner_marker)
            except wda_errors as error:
                error.stage = 'runner-status'
                raise
        if not bootstrap and calibrate:
            calibrate_display(client)
        if proxy.poll() is not None:
            raise ReadbackError('owned USB WDA forward exited')
        yield client
    finally:
        proxy.terminate()
        try:
            proxy.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proxy.kill()
            proxy.wait()


def run(target, session, request, width, height):
    started = time.monotonic()
    with usb_wda(Settings, target, session, width, height, runner=request['runnerBundle'],
                     runner_marker=request.get('runnerMarker'), tool_lookup=request.get('toolLookup')) as client:
        try:
            result = read_and_set_radios(client, request['desired'], started)
        except (ReadbackError, OSError, ValueError, KeyError, http.client.HTTPException) as exc:
            # Still report how the phone was left.
            reason = str(exc) if isinstance(exc, ReadbackError) else 'radio readback failed'
            result = dict(fields={}, before={}, changed=[], issue=reason, failed=True)
        finally:
            left = client.leave()
        print(json.dumps(dict(result, **left)))


def read_and_set_radios(client, desired, started):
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
    volume, joined = None, False
    # The caller stops this helper after 55 seconds. Only open Control Centre
    # while there is time left to read it and close it again.
    if time.monotonic() - started < 26:
        try:
            volume, joined = client.read_control_center()
        except (ReadbackError, OSError, ValueError, KeyError, http.client.HTTPException):
            pass
    wifi_source = 'settings-switch' if final['wifi'] is not None else None
    if wifi_source is None and joined and not changed and not issue:
        final['wifi'], wifi_source = True, 'status-bar'
    final['volume'] = volume
    return dict(fields=final, before=before, changed=changed, issue=issue, wifiSource=wifi_source)


def literal(value):
    """Quote arbitrary text as an XPath string literal, not a selector."""
    if "'" not in value:
        return "'" + value + "'"
    return 'concat(' + ', "\'", '.join("'" + part + "'" for part in value.split("'")) + ')'


def element_id(row):
    if not isinstance(row, dict):
        raise ReadbackError('invalid WDA element')
    ids = [row[field] for field in ('element-6066-11e4-a52e-4f735466cecf', 'ELEMENT') if field in row]
    if not ids or not all(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,120}', value)
                          and value == ids[0] for value in ids):
        raise ReadbackError('invalid WDA element handle')
    return ids[0]


def alert_summary(lines, app):
    title, *body = lines or ['']
    kind, _ = classify_alert(title, [], app, body=body)
    private = blocked_kind(' '.join(lines))
    return dict(alertKind=kind, alertTitle='[MASKED]' if private else title[:256],
                alertText='[MASKED]' if private else '\n'.join(lines)[:1200])


def source_alerts(root, sheets=False):
    apps = list(root.iter('XCUIElementTypeApplication'))
    tags = ('XCUIElementTypeAlert', 'XCUIElementTypeSheet') if sheets else ('XCUIElementTypeAlert',)
    alerts = []
    for app in apps:
        for node in app.iter():
            if node.tag not in tags or node.get('visible') != 'true':
                continue
            visible = [child for child in node.iter() if child.get('visible') == 'true']
            buttons = [child for child in visible if child.tag == 'XCUIElementTypeButton']
            button_children = {child for button in buttons for child in button.iter()}
            lines = [line for child in visible if child.tag == 'XCUIElementTypeStaticText' and child not in button_children
                     for line in (child.get('label') or child.get('value') or '').splitlines()]
            alerts.append((app, node, visible, lines, [button.get('label') for button in buttons]))
    return apps, alerts


class TestTap(BoundWda):
    strict_session = True

    def safe_settings(self, bundle, managed_dvt=False):
        conf = self.call('/appium/settings')
        if conf.get('defaultActiveApplication') not in (('auto',) if managed_dvt else (bundle, 'auto')):
            raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_ACTIVE_APPLICATION_MISMATCH')
        if conf.get('autoClickAlertSelector') != '' or conf.get('defaultAlertAction') != '':
            raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_ALERT_AUTOMATION_UNSAFE')
        return conf

    def binding(self, bundle, managed_dvt=False):
        return self.safe_settings(bundle, managed_dvt)['defaultActiveApplication']

    def buttons(self):
        try:
            labels = self.call('/wda/alert/buttons')
            return labels if isinstance(labels, list) and all(isinstance(label, str) for label in labels) else []
        except ReadbackError:
            return []  # Older WDA: use verified SpringBoard source for the actual decision.

    def foreground_evidence(self, bundle, on_screen, locked, alert, launched_at_ms):
        readback = dict(activeApps=[], frontmost=None, locked=locked if type(locked) is bool else 'UNVERIFIED',
                        alert=alert)
        if isinstance(on_screen, list):
            for item in on_screen[:8]:
                observed = item.get('bundleId') if isinstance(item, dict) else None
                observed_pid = item.get('pid') if isinstance(item, dict) else None
                if isinstance(observed, str) and re.fullmatch(r'[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+', observed) and len(observed) <= 254:
                    kind = 'springboard' if observed == 'com.apple.springboard' else 'target' if observed == bundle else 'other-app'
                    readback['activeApps'].append(dict(bundle=observed, pid=observed_pid if type(observed_pid) is int and observed_pid > 0 else None,
                                                       kind=kind))
            if len(on_screen) == len(readback['activeApps']) == 1:
                readback['frontmost'] = readback['activeApps'][0]
        elapsed = max(0, time.time_ns() // 1_000_000 - launched_at_ms) if type(launched_at_ms) is int else 'UNVERIFIED'
        return dict(foregroundReadback=readback, elapsedSinceLaunchMs=elapsed)

    def read_source_alerts(self, *, sheets=False):
        source = self.read_source()
        if not isinstance(source, str):
            raise ReadbackError('invalid WDA source', 'WDA_INVALID_RESPONSE')
        return source_alerts(ET.fromstring(source), sheets=sheets)

    @staticmethod
    def add_source_evidence(readback, tree, name=''):
        roots, alerts = tree
        readback['sourceRoots'] = [(root.get('name') or '')[:120] for root in roots[:8]]
        if len(alerts) != 1:
            readback['alert'] = dict(present=bool(alerts), source='wda-source', count=len(alerts))
            return
        _, node, _, lines, labels = alerts[0]
        summary = alert_summary(lines, name)
        private = blocked_kind(' '.join([*lines, *(label or '' for label in labels)])) or any(child.tag in (
            'XCUIElementTypeTextField', 'XCUIElementTypeSecureTextField',
            'XCUIElementTypeTextView', 'XCUIElementTypeSearchField') for child in node.iter())
        readback['alert'] = dict(present=True, source='wda-source', kind=summary['alertKind'],
                                 title='[MASKED]' if private else summary['alertTitle'],
                                 text='[MASKED]' if private else summary['alertText'],
                                 buttons=['[MASKED]'] if private else [(label or '')[:100] for label in labels[:8]])

    def mismatch_evidence(self, bundle, apps, locked, name=''):
        result = self.foreground_evidence(bundle, apps, locked, dict(present='UNVERIFIED'), None)
        if locked is not False:
            return result
        readback = result['foregroundReadback']
        try:
            active = self.call('/wda/activeAppInfo')
            observed = self.foreground_evidence(bundle, [active], locked, {}, None)['foregroundReadback']['frontmost']
            if observed:
                readback['activeAppInfo'] = dict(bundleId=observed['bundle'], pid=observed['pid'])
                if observed in readback['activeApps'] and observed['pid']:
                    readback.update(frontmost=observed, source='wda-active-app-info')
        except wda_errors:
            pass
        try:
            self.add_source_evidence(readback, self.read_source_alerts(sheets=True), name)
        except wda_errors + (ET.ParseError,):
            pass
        return result

    def owned_dialog(self, bundle, name, aliases, alert, button):
        roots, alerts = self.read_source_alerts(sheets=True)
        if alert is no_alert and not alerts:
            return None

        def refuse():
            # Do not route a refused in-app dialog through automatic handling.
            raise TapRefused('ALERT_PRESENT', alertKind='unverified-owned-dialog', ownedDialog=True,
                             alertTitle='[MASKED]', alertText='[MASKED]')

        if len(roots) != 1 or len(alerts) != 1 or not button:
            refuse()
        app, node, _, lines, labels = alerts[0]
        root_name = app.get('name')
        if (app is not roots[0] or root_name not in (bundle, name, *aliases)
                or app.get('bundleId', bundle) != bundle or not lines or not lines[0]
                or not all(isinstance(label, str) for label in labels) or labels.count(button) != 1):
            refuse()
        title, *body = lines
        if (alert is not no_alert and (not isinstance(alert, str) or ' '.join(alert.split()) != ' '.join(' '.join(lines).split()))
                or blocked_kind('\n'.join([*lines, *labels])) or test_prompt_block(title, body, labels)
                or foreign_permission_title(title, name)
                or any(child.tag in ('XCUIElementTypeTextField', 'XCUIElementTypeSecureTextField',
                                     'XCUIElementTypeTextView', 'XCUIElementTypeSearchField') for child in node.iter())):
            refuse()
        handle = self.alert_control(root_name, node.tag, title, button)
        if not handle:
            refuse()
        return (root_name, node.tag, lines, labels, handle)

    @staticmethod
    def is_target(row, bundle, pid):
        return (isinstance(row, dict) and row.get('bundleId') == bundle
                and type(row.get('pid')) is int and row['pid'] > 0 and row['pid'] == pid)

    @staticmethod
    def springboard_only(apps):
        return (isinstance(apps, list) and len(apps) == 1 and isinstance(apps[0], dict)
                and apps[0].get('bundleId') == 'com.apple.springboard'
                and type(apps[0].get('pid')) is int and apps[0]['pid'] > 0)

    def running_foreground(self, bundle):
        # Query XCTest process state, independent of the accessibility app list.
        state = self.call('/wda/apps/state', {'bundleId': bundle})
        return type(state) is int and state == 4  # XCUIApplicationStateRunningForeground

    @contextmanager
    def prefer_owned_foreground(self, bundle, enabled, *, alert_clear=False):
        if not enabled or not self.springboard_only(self.call('/wda/apps/list')) or self.call('/wda/locked') is not False:
            yield False
            return
        if (self.binding(bundle) != 'auto'
                or not alert_clear and self.call('/alert/text', no_alert_ok=True) is not no_alert
                or not self.running_foreground(bundle)):
            yield False
            return

        def select(value):
            self.call('/appium/settings', {'settings': {'defaultActiveApplication': value}})
            if self.binding(bundle) != value:
                raise ReadbackError('WDA active application selection not verified', 'WDA_ACTIVE_APPLICATION_MISMATCH')

        # WDA selects this bundle only while XCTest reports it in foreground.
        # This changes routing in the existing session, not device app focus.
        try:
            select(bundle)
            yield True
        finally:
            select('auto')

    def recovered_foreground(self, bundle, pid, apps, locked):
        evidence = self.foreground_evidence(bundle, apps, locked, dict(present='UNVERIFIED'), None)
        if (locked is not False or not isinstance(apps, list) or len(apps) != 1
                or not (self.springboard_only(apps) or self.is_target(apps[0], bundle, pid))
                or self.binding(bundle) != bundle or not self.running_foreground(bundle)
                or not self.is_target(self.call('/wda/activeAppInfo'), bundle, pid)):
            raise TapRefused('FOREGROUND_MISMATCH', **evidence)
        evidence['foregroundReadback'].update(frontmost=dict(bundle=bundle, pid=pid, kind='target'),
                                              source='wda-owned-app-state')
        return evidence

    def guard(self, bundle, pid, name, managed_dvt=False, *, aliases=None, dialog_button=None, recovered=False):
        self.binding(bundle, managed_dvt)
        on_screen = self.call('/wda/apps/list')
        locked = self.call('/wda/locked')
        alert = self.call('/alert/text', no_alert_ok=True)
        front = on_screen[0] if isinstance(on_screen, list) and len(on_screen) == 1 else None

        if recovered:
            self.recovered_foreground(bundle, pid, on_screen, locked)

        def verified_target():
            return recovered or (locked is False and self.is_target(front, bundle, pid)
                                 and (not managed_dvt or self.is_target(self.call('/wda/activeAppInfo'), bundle, pid)))

        if aliases and verified_target():
            dialog = self.owned_dialog(bundle, name, aliases, alert, dialog_button)
            if dialog is not None:
                return dialog
        if alert is not no_alert:
            summary = alert_summary(alert.splitlines() if isinstance(alert, str) else [], name)
            labels = self.buttons()
            raise TapRefused('ALERT_PRESENT', buttons=labels, **summary, **self.foreground_evidence(
                bundle, on_screen, locked, dict(present=True, kind=summary['alertKind'], buttons=labels), None))
        if not verified_target():
            raise TapRefused('FOREGROUND_MISMATCH', **self.mismatch_evidence(bundle, on_screen, locked))

    def alert_control(self, app_name, tag, title, button, control='XCUIElementTypeButton'):
        expr = (f'//XCUIElementTypeApplication[@name={literal(app_name)}]'
                f'//{tag}[@visible="true" and .//XCUIElementTypeStaticText[@label={literal(title)} and @visible="true"]]'
                f'//{control}[@label={literal(button)} and @visible="true" and @enabled="true"]')
        matches = self.call('/elements', {'using': 'xpath', 'value': expr})
        if isinstance(matches, list) and len(matches) == 1:
            handle = element_id(matches[0])
            if self.call('/element/' + handle + '/attribute/hittable') is True:
                return handle

    def sample(self, kind, value, *, name_fallback=False):
        apps = self.call('/elements', {'using': 'class name', 'value': 'XCUIElementTypeApplication'})
        if not isinstance(apps, list) or len(apps) != 1:
            raise TapRefused('UI_TARGET_UNRESOLVED')
        root = element_id(apps[0])
        attr = 'name' if kind == 'id' else 'label'
        # Native predicates avoid XPath's full accessibility-tree serialization.
        # Query all matches so ambiguity still refuses input.
        expr = (f'{attr} == {json.dumps(value, ensure_ascii=False)} AND visible == true AND enabled == true '
                "AND type != 'XCUIElementTypeApplication'")
        matches = self.call('/element/' + root + '/elements', {'using': 'predicate string', 'value': expr})
        if not isinstance(matches, list) or len(matches) != 1:
            raise TapRefused('UI_TARGET_UNRESOLVED', ocrEligible=kind == 'text' and matches == [])
        handle = element_id(matches[0])
        route = '/element/' + handle
        if (self.call(route + '/attribute/' + attr) != value
                # WDA exposes the label as the name when the identifier is absent.
                or kind == 'id' and not name_fallback and self.call(route + '/attribute/label') == value
                or self.call(route + '/attribute/hittable') is not True):
            raise TapRefused('UI_TARGET_UNRESOLVED')
        rect = self.call(route + '/rect')
        x, y, w, h = (rect[name] for name in ('x', 'y', 'width', 'height'))
        if not (w > 0 and h > 0 and 0 <= x < x + w <= self.width and 0 <= y < y + h <= self.height):
            raise TapRefused('UI_TARGET_UNRESOLVED')
        return root, handle, rect


    def text_ocr(self, value, helper):
        # Fresh WDA screenshot from the same bound device. Vision runs locally;
        # only exact candidate boxes leave the helper, never the OCR transcript.
        screenshot = self.call('/screenshot')
        try:
            result = subprocess.run(['xcrun', 'swift', helper],
                                    input=json.dumps(dict(image=screenshot, text=value)).encode(),
                                    capture_output=True, timeout=20)
            if result.returncode != 0:
                raise ValueError()
            matches = json.loads(result.stdout)['matches']
        except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
            raise TapRefused('UI_TARGET_UNRESOLVED', reasonCode='OCR_UNAVAILABLE') from None
        if not isinstance(matches, list) or len(matches) != 1:
            raise TapRefused('UI_TARGET_UNRESOLVED', reasonCode='OCR_NO_MATCH' if matches == [] else 'OCR_AMBIGUOUS')
        box = matches[0]
        try:
            x, y, w, h = (float(box[field]) for field in ('x', 'y', 'width', 'height'))
            if not (all(math.isfinite(n) for n in (x, y, w, h)) and w > 0 and h > 0
                    and 0 <= x < x + w <= 1 and 0 <= y < y + h <= 1):
                raise ValueError()
        except (ValueError, KeyError, TypeError):
            raise TapRefused('UI_TARGET_UNRESOLVED', reasonCode='OCR_INVALID_BOUNDS') from None
        return (x * self.width, y * self.height, w * self.width, h * self.height)


wda_errors = (OSError, http.client.HTTPException, ReadbackError, ValueError, KeyError, TypeError, AttributeError)


def dispatch_prepared_point(target, session, request, width, height):
    stage = 'tap-pre-dispatch'
    try:
        x, y = map(int, request['value'].split(','))
        if not session or not (0 <= x < width and 0 <= y < height):
            return dict(status='UI_TARGET_UNRESOLVED', reasonCode='WDA_PRELAUNCH_POINT_REQUIRED', stage=stage, tapped=False)
        point = dict(x=x, y=y)
        # The controller supplied fresh native proof. Connecting the USB
        # forward must not probe /status or any XCTest readback for this path.
        with usb_wda(BoundWda, target, session, width, height, bootstrap=True, tool_lookup=request.get('toolLookup')) as client:
            print('WDA_DISPATCH_READY', flush=True)
            if sys.stdin.readline(4) != 'GO\n':
                return dict(status='FOREGROUND_MISMATCH', reasonCode='IOS_NATIVE_FOREGROUND_CHANGED', stage=stage, tapped=False)
            if type(request.get('dispatchBy')) is not int or time.time() * 1000 >= request['dispatchBy']:
                return dict(status='FOREGROUND_MISMATCH', reasonCode='IOS_NATIVE_PROOF_EXPIRED', stage=stage, tapped=False)
            stage = 'tap-dispatch'
            client.request(client.session + coordinate_tap_route, point, bound=True, max_bytes=16384, timeout=4)
        return dict(status='PASS', tapped=True, point=point, resolution='coordinates')
    except wda_errors as exc:
        failure = readback_failure(exc, stage)
        if stage != 'tap-dispatch':
            return dict(failure, status='IOS_TAP_UNAVAILABLE', tapped=False)
        return dict(status='TAP_UNVERIFIED', reasonCode=failure['reasonCode'], stage=stage, lastReadback=failure)


def run_prepared_foreground(target, session, request, width, height):
    reads = []
    stage = 'foreground-readback'
    tapped = False
    dispatch = None
    read_only = request['readOnly']
    generic = request.get('preparedRaw') is True

    def probe(endpoint, prefix, read):
        timeout = 2
        started = time.monotonic()
        receipt = dict(stage=stage, endpoint=endpoint, timeoutMs=timeout * 1000, startedAtMs=round(time.time() * 1000))
        reads.append(receipt)
        try:
            read(timeout)
            if time.monotonic() - started >= timeout:
                raise TimeoutError()
            receipt['status'] = 'PASS'
        except TapRefused as exc:
            receipt.update(status=exc.result['status'], reasonCode=exc.result['reasonCode'])
            raise TapRefused(exc.result['status'], reasonCode=exc.result['reasonCode'], endpoint=endpoint) from None
        except wda_errors as exc:
            cause = readback_failure(exc, stage)['reasonCode']
            code = prefix + ('_TIMEOUT' if cause == 'ENDPOINT_TIMEOUT' else '_UNVERIFIED')
            receipt.update(status='FAIL', reasonCode=code, cause=cause)
            raise TapRefused('WDA_UNAVAILABLE', reasonCode=code, endpoint=endpoint) from None
        finally:
            receipt['durationMs'] = round((time.monotonic() - started) * 1000)

    def bound(route, timeout, payload=None):
        return client.request(client.session + route, payload, bound=True, timeout=timeout, max_bytes=16384)

    def settings(timeout):
        conf = bound('/appium/settings', timeout)
        if not isinstance(conf, dict) or conf.get('defaultActiveApplication') != 'auto':
            raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_ACTIVE_APPLICATION_MISMATCH')
        if (conf.get('autoClickAlertSelector') != '' or conf.get('defaultAlertAction') != ''
                or conf.get('respectSystemAlerts') is not True):
            raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_ALERT_ROUTING_UNVERIFIED')
        if not idle_settings_verified(conf):
            raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_IDLE_SETTINGS_UNVERIFIED')
        reads[-1]['idleSettings'] = {key: conf[key] for key in no_idle_settings}

    def foreground(timeout):
        state = bound('/wda/apps/state', timeout, {'bundleId': request['bundle']})
        if type(state) is not int or state not in range(5):
            raise ReadbackError('invalid XCTest application state', 'WDA_INVALID_APP_STATE')
        if state != 4:  # XCUIApplicationStateRunningForeground, not merely a running PID.
            raise TapRefused('FOREGROUND_MISMATCH', reasonCode='WDA_APP_NOT_FOREGROUND')

    springboard_route = '/wda/res/springboard-alert-v1'

    def alerts(timeout):
        # Stock /elements can silently fall back to the foreground app. Only
        # the dedicated, session-bound runner route can attest its query root.
        try:
            proof = client.request(client.session + springboard_route, bound=True, detect_unsupported=True,
                                   timeout=timeout, max_bytes=16384)
        except ReadbackError as exc:
            if exc.reason_code == 'WDA_UNKNOWN_COMMAND':
                raise TapRefused('WDA_UNAVAILABLE', reasonCode='WDA_SPRINGBOARD_PREDICATE_UNSUPPORTED') from None
            raise
        if (not isinstance(proof, dict) or proof.get('bundleId') != 'com.apple.springboard'
                or type(proof.get('pid')) is not int or proof['pid'] <= 0 or type(proof.get('present')) is not bool):
            raise ReadbackError('invalid SpringBoard alert proof', 'WDA_INVALID_SPRINGBOARD_PREDICATE')
        if proof['present']:
            raise TapRefused('ALERT_PRESENT', reasonCode='WDA_SPRINGBOARD_PREDICATE_MATCH')

    def raw_tap_preflight(timeout):
        # The v1 runner reports XCTest device dimensions in points, not
        # native pixels. DVT independently proved this viewport.
        expected = {'protocol': 1, 'width': width, 'height': height}
        evidence = dict(received=False, fields=[], units='points', expected=expected)
        reads[-1]['rawTapProof'] = evidence
        try:
            proof = client.request(client.session + raw_tap_route, bound=True, detect_unsupported=True,
                                   timeout=timeout, max_bytes=16384)
        except ReadbackError as exc:
            if exc.reason_code == 'WDA_UNKNOWN_COMMAND':
                raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_RAW_TAP_UNSUPPORTED') from None
            raise

        def receipt_value(value):
            # Python can decode non-finite numbers; keep their evidence JSON-safe.
            if type(value) is float and not math.isfinite(value):
                return str(value)
            if isinstance(value, dict):
                return {key: receipt_value(item) for key, item in value.items()}
            if isinstance(value, list):
                return [receipt_value(item) for item in value]
            return value

        evidence.update(received=True, type=type(proof).__name__)
        if isinstance(proof, dict):
            evidence['fields'] = [dict(name=key, type=type(value).__name__, value=receipt_value(value))
                                  for key, value in sorted(proof.items())]
        else:
            evidence['value'] = receipt_value(proof)
        if (not isinstance(proof, dict) or proof.keys() != expected.keys()
                or any(type(proof[key]) not in (int, float) or proof[key] != value for key, value in expected.items())):
            raise ReadbackError('raw tap route or portrait viewport mismatch', 'WDA_INVALID_RAW_TAP_PROOF')

    def guard():
        probe('GET /appium/settings', 'WDA_SETTINGS', settings)
        probe('POST /wda/apps/state', 'WDA_APP_STATE', foreground)
        probe('GET ' + springboard_route, 'WDA_SPRINGBOARD_PREDICATE', alerts)

    try:
        with usb_wda(TestTap, target, session, width, height, bootstrap=True, tool_lookup=request.get('toolLookup')) as client:
            probe('GET /status', 'WDA_RUNNER_STATUS', lambda timeout: client.verify_runner(request['runnerBundle'], timeout=timeout))
            guard()
            if not read_only:
                stage = 'tap-pre-dispatch'
                def viewport_point(value):
                    x, y = map(int, value.split(','))
                    if not (0 <= x < width and 0 <= y < height):
                        raise TapRefused('UI_TARGET_UNRESOLVED', reasonCode='WDA_POINT_OUT_OF_BOUNDS')
                    return x, y

                if not generic:
                    x, y = viewport_point(request['value'])
                probe('GET ' + raw_tap_route, 'WDA_RAW_TAP', raw_tap_preflight)
                print('WDA_DISPATCH_READY', flush=True)
                permit = sys.stdin.readline(32 if generic else 4)
                if generic:
                    match = re.fullmatch(r'GO ([0-9]{1,5},[0-9]{1,5})\n', permit)
                    if match is None:
                        raise TapRefused('FOREGROUND_MISMATCH', reasonCode='WDA_NATIVE_DISPATCH_UNVERIFIED')
                    x, y = viewport_point(match[1])
                elif permit != 'GO\n':
                    raise TapRefused('FOREGROUND_MISMATCH', reasonCode='WDA_NATIVE_DISPATCH_UNVERIFIED')
                # Re-check foreground and alert state after the controller has
                # verified both exact PIDs, the screen lock and the lease.
                guard()
                stage = 'tap-dispatch'
                dispatch = dict(endpoint='POST ' + raw_tap_route, timeoutMs=4000)
                started = time.monotonic()
                try:
                    proof = bound(raw_tap_route, 4, dict(x=x, y=y, width=width, height=height))
                    valid_outcomes = {'ACKNOWLEDGED': None, 'ACK_TIMEOUT': 'WDA_RAW_TAP_ACK_TIMEOUT',
                                      'ACK_FAILED': 'WDA_RAW_TAP_ACK_FAILED'}
                    outcome = proof.get('outcome') if isinstance(proof, dict) else None
                    if proof == {'outcome': 'REFUSED'}:
                        dispatch['runner'] = proof
                        raise TapRefused('IOS_TAP_UNAVAILABLE', reasonCode='WDA_RAW_TAP_REFUSED', endpoint=dispatch['endpoint'])
                    fields = ('setupMs', 'synthesizeMs') + (() if outcome == 'ACK_TIMEOUT' else ('ackMs',))
                    if (not isinstance(outcome, str) or outcome not in valid_outcomes
                            or any(type(proof.get(key)) is not int or proof[key] < 0 for key in fields)):
                        raise ReadbackError('invalid raw tap acknowledgement', 'WDA_RAW_TAP_ACK_UNVERIFIED')
                    dispatch['runner'] = dict(outcome=outcome, **{key: proof[key] for key in fields})
                    if valid_outcomes[outcome]:
                        raise ReadbackError('raw tap did not confirm XCTest acknowledgement', valid_outcomes[outcome])
                finally:
                    dispatch['durationMs'] = round((time.monotonic() - started) * 1000)
                tapped = True
                if not generic:
                    stage = 'post-tap-readback'
                    guard()
    except TapRefused as exc:
        return dict(exc.result, stage=stage, tapped=tapped, foregroundReadbacks=reads,
                    **({'tapDispatch': dispatch} if dispatch else {}))
    except (subprocess.TimeoutExpired,) + wda_errors as exc:
        failure = readback_failure(exc, stage)
        if stage == 'tap-dispatch':
            return dict(failure, status='TAP_UNVERIFIED', stage=stage, endpoint='POST ' + raw_tap_route,
                        tapped='UNVERIFIED', foregroundReadbacks=reads, tapDispatch=dispatch)
        return dict(failure, tapped=tapped, foregroundReadbacks=reads, **({'tapDispatch': dispatch} if dispatch else {}))
    return dict(status='PASS', tapped=tapped, foregroundReadbacks=reads,
                **({'resolution': 'coordinates', 'point': dict(x=x, y=y), 'tapDispatch': dispatch} if tapped else {}))


def run_tap(target, session, request, width, height):
    if request.get('preparedIdleFree') is True:
        return dispatch_prepared_point(target, session, request, width, height)
    if request.get('preparedForeground') is True:
        return run_prepared_foreground(target, session, request, width, height)
    marker = request.get('runnerMarker')
    if request.get('checkBinding') is True:
        verify_idle_free = request.get('verifyIdleFree') is True
        stage = 'bound-readback'
        try:
            # Screenshots need no coordinates. Native point taps prove their
            # display later, inside the foreground guard.
            with usb_wda(TestTap, target, session, width, height,
                         calibrate=not (request.get('screenshotOnly') or request.get('deferCalibration')),
                         runner=request['runnerBundle'], runner_marker=marker, tool_lookup=request.get('toolLookup')) as client:
                started = time.monotonic()
                if verify_idle_free:
                    stage = 'prelaunch-settings'
                settings = client.safe_settings(request['bundle'], bool(marker) or verify_idle_free)
                if verify_idle_free and not idle_settings_verified(settings):
                    raise SessionFailure('WDA_SESSION_UNAVAILABLE', 'prelaunch-settings', 'idle-free settings did not read back',
                                         reasonCode='WDA_IDLE_SETTINGS_UNVERIFIED')
                return dict(status='PASS', readiness=dict(client.readiness,
                            sessionSettingsMs=round((time.monotonic() - started) * 1000)))
        except SessionFailure as exc:
            return exc.result
        except TapRefused as exc:
            return dict(exc.result, stage=stage) if verify_idle_free else exc.result
        except wda_errors as exc:
            return readback_failure(exc, stage)
    bundle, pid, name, kind = (request[field] for field in ('bundle', 'pid', 'name', 'kind'))
    status = 'IOS_TAP_UNAVAILABLE'
    tapped = False
    phase = 'foreground-readback'
    resolution = 'coordinates' if kind == 'point' else 'accessibility'
    native_display = request.get('nativeDisplay')
    aliases = request.get('ownedDialogAliases')
    dialog = None
    allow_springboard_lag = request.get('allowSpringboardLag') is True
    try:
        with (usb_wda(TestTap, target, session, width, height, calibrate=native_display is None and not allow_springboard_lag,
                      runner=request['runnerBundle'], runner_marker=marker, tool_lookup=request.get('toolLookup')) as client,
              client.prefer_owned_foreground(bundle, allow_springboard_lag) as recovered):
            value = request.get('value')
            button = value if kind in ('text', 'desc') and not request.get('readOnly') else None

            def guard(button=None):
                return client.guard(bundle, pid, name, bool(marker), aliases=aliases, dialog_button=button, recovered=recovered)

            dialog = guard(button)
            if recovered and dialog is None:
                raise TapRefused('UI_TARGET_UNRESOLVED', ownedDialog=True)

            def stable_guard():
                if guard(button) != dialog:
                    raise TapRefused('UI_TARGET_CHANGED')

            if native_display is not None or allow_springboard_lag and not recovered:
                calibrate_display(client, native_display)
            if request.get('readOnly') is True:
                if native_display is not None:
                    stable_guard()
                    verify_portrait(client)
                return dict(status='PASS', readiness=client.readiness)
            if dialog is not None:
                time.sleep(0.3)
                route, payload = '/element/' + dialog[-1] + '/click', {}
                resolution = 'owned-dialog'
            elif kind == 'point':
                x, y = map(int, value.split(','))
                if not (0 <= x < width and 0 <= y < height):
                    raise TapRefused('UI_TARGET_UNRESOLVED')
                route, payload = coordinate_tap_route, dict(x=x, y=y)
            elif kind == 'type':
                field = element_id(client.call('/element/active'))
                base = '/element/' + field
                if client.call(base + '/attribute/type') not in ('XCUIElementTypeTextField', 'XCUIElementTypeTextView'):
                    raise TapRefused('UI_TARGET_UNRESOLVED')
                labels = ' '.join(str(client.call(base + '/attribute/' + attr) or '') for attr in ('name', 'label'))
                if re.search(r'password|passcode|one[ -]?time|verification.?code|security.?code|\botp\b|密码|口令|验证码', labels, re.I):
                    raise TapRefused('UI_TARGET_UNRESOLVED')
                if element_id(client.call('/element/active')) != field:
                    raise TapRefused('UI_TARGET_CHANGED')
                route, payload = base + '/value', {'value': list(value)}
            else:
                try:
                    first = client.sample(kind, value)
                except TapRefused as exc:
                    if request.get('pinnedDvt') or not exc.result.get('ocrEligible') or not request.get('ocrHelper'):
                        raise
                    stable_guard()
                    first = client.text_ocr(value, request['ocrHelper'])
                    stable_guard()
                    time.sleep(0.3)
                    # Require the tree still to have no match before the second
                    # fresh screenshot; do not combine two different UI states.
                    try:
                        client.sample(kind, value)
                    except TapRefused as second_error:
                        if not second_error.result.get('ocrEligible'):
                            raise TapRefused('UI_TARGET_CHANGED') from None
                    else:
                        raise TapRefused('UI_TARGET_CHANGED')
                    second = client.text_ocr(value, request['ocrHelper'])
                    if first != second:
                        raise TapRefused('UI_TARGET_CHANGED')
                    x, y, w, h = second
                    route, payload = coordinate_tap_route, dict(x=x + w / 2, y=y + h / 2)
                    resolution = 'screenshot-vision'
                else:
                    time.sleep(0.3)
                    stable_guard()
                    second = client.sample(kind, value)
                    if first != second:
                        raise TapRefused('UI_TARGET_CHANGED')
                    route, payload = '/element/' + second[1] + '/click', {}
            stable_guard()
            if native_display is not None:
                verify_portrait(client)
            status = 'TAP_UNVERIFIED'
            phase = 'tap-dispatch'
            client.call(route, payload)
            tapped = True
            phase = 'post-tap-readback'
            guard()
        return dict(status='PASS', resolution=resolution, point=payload if route == coordinate_tap_route else None,
                    **({'readiness': client.readiness} if native_display is not None else {}))
    except TapRefused as exc:
        result = dict(exc.result, tapped=tapped, resolution=resolution if tapped else None,
                      point=payload if tapped and route == coordinate_tap_route else None)
        if dialog is not None:
            result['ownedDialog'] = True
        return result
    except wda_errors + (ET.ParseError,) as exc:
        if not tapped and status == 'IOS_TAP_UNAVAILABLE':
            return dict(readback_failure(exc, phase), tapped=False)
        failure = readback_failure(exc, phase)
        return dict(status=status, tapped=tapped, lastReadback=failure)


class SystemAlert(TestTap):
    def check_foreground(self, req, *, allow_overlay, active_application, alert_clear=False, source_tree=None):
        bundle, pid = req['bundle'], req['pid']
        apps = self.call('/wda/apps/list')
        locked = self.call('/wda/locked')
        evidence = self.foreground_evidence(bundle, apps, locked,
                                            dict(present=False if alert_clear else 'UNVERIFIED'), req.get('launchedAtMs'))
        readback = evidence['foregroundReadback']
        candidates = readback['activeApps']
        if readback['frontmost'] is not None:
            readback['source'] = 'wda-apps-list'
        if locked is False and isinstance(apps, list) and len(apps) == len(candidates):
            # Admit a borrowed build to the scoped alert proof, not to the
            # clear-foreground result, when a system overlay hides its PID.
            if allow_overlay and req.get('borrowedPermission') and any(app['kind'] == 'springboard' and app['pid'] for app in candidates):
                return evidence
            owned = [app for app in candidates if app['bundle'] == bundle or app['pid'] == pid]
            if owned == [dict(bundle=bundle, pid=pid, kind='target')]:
                if len(candidates) == 1 and not req.get('runnerMarker'):
                    return evidence
                if active_application == 'auto' and all(app['pid'] is not None for app in candidates):
                    # The active list is not ordered front-to-back. Ask WDA's
                    # automatic display selector and corroborate its answer with the list.
                    try:
                        active = self.call('/wda/activeAppInfo')
                        selected_bundle = active.get('bundleId') if isinstance(active, dict) else None
                        selected_pid = active.get('pid') if isinstance(active, dict) else None
                        if (isinstance(selected_bundle, str) and len(selected_bundle) <= 254
                                and re.fullmatch(r'[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+', selected_bundle)
                                and type(selected_pid) is int and selected_pid > 0):
                            readback['activeAppInfo'] = dict(bundleId=selected_bundle, pid=selected_pid)
                            matches = [app for app in candidates if app['bundle'] == selected_bundle and app['pid'] == selected_pid]
                            if len(matches) == 1:
                                readback.update(frontmost=matches[0], source='wda-active-app-info')
                                if matches == owned:
                                    return evidence
                        else:
                            readback['activeAppInfo'] = None
                    except wda_errors as exc:
                        readback['activeAppInfoStatus'] = readback_failure(exc, 'active-app-info')['reasonCode']
                # This only admits a prompt to the existing system-alert proof;
                # the clear readback never grants foreground from overlay membership.
                if allow_overlay and len(candidates) == 2 and any(app['kind'] == 'springboard' and app['pid'] for app in candidates):
                    return evidence
        if not alert_clear:
            # Check whether a classic runner reports a system overlay at the alert endpoint.
            try:
                text = self.call('/alert/text', no_alert_ok=True)
                readback['alert'] = dict(present=text is not no_alert)
                if text is not no_alert:
                    labels = self.buttons()
                    lines = text.splitlines() if isinstance(text, str) else []
                    readback['alert'].update(kind=alert_summary(lines, req['name'])['alertKind'], buttons=labels)
                    # Classic WDA may report only SpringBoard during a system
                    # prompt. This admits alert proof, not a clear launch.
                    if (allow_overlay and (req.get('pinnedDvt') or req.get('springboardEndpoint')) and locked is False
                            and isinstance(apps, list) and len(apps) == len(candidates) == 1
                            and candidates[0]['kind'] == 'springboard' and candidates[0]['pid']):
                        return evidence
            except wda_errors:
                pass
        # Keep launch polling on its original foreground gate and budget. The
        # selector is not evidence on samples where the gate could not use it.
        # Reuse an already-read scoped alert tree, never take a second snapshot.
        if source_tree is not None and locked is False:
            self.add_source_evidence(readback, source_tree)
        raise TapRefused('FOREGROUND_MISMATCH', **evidence)

    def system_prompt_state(self, req, wait=0):
        """Read whether the app is clear of system prompts, without querying its UI.

        With no system alert, WDA's /alert/text searches the app's own tree. A
        feed playing video can hold that read, and the app, long after we leave.
        iOS lists SpringBoard as active while its prompt is up, so two samples
        of only the exact unlocked app PID mean no system prompt covers it.
        """
        deadline = time.monotonic() + wait
        clear = 0
        while True:
            apps = self.call('/wda/apps/list')
            locked = self.call('/wda/locked')
            only_app = (locked is False and isinstance(apps, list) and len(apps) == 1
                        and self.is_target(apps[0], req['bundle'], req['pid']))
            clear = clear + 1 if only_app else 0
            if clear == 2 or not only_app and time.monotonic() >= deadline:
                alert = dict(present=False if only_app else 'UNVERIFIED', source='wda-apps-list')
                return only_app, self.foreground_evidence(req['bundle'], apps, locked, alert, req.get('launchedAtMs'))
            time.sleep(0.3)

    def alert_binding(self, req):
        scoped = any(req.get(flag) for flag in ('transferPermission', 'borrowedPermission', 'ownDvtPermission'))
        return self.binding('auto' if scoped else req['bundle'], bool(req.get('runnerMarker')))

    def sample_alert(self, req):
        active_application = self.alert_binding(req)
        alert = self.call('/alert/text', no_alert_ok=True)
        tree = None
        if alert is no_alert:
            verify = req.get('verifyForeground') or req.get('verifyClear')
            if req.get('aliasContacts') and active_application == 'auto':
                tree = self.read_source_alerts(sheets=True)
                if tree[1]:
                    return self.alias_contacts(req, tree)
            if req.get('mixedPermissionTree'):
                tree = self.read_source_alerts(sheets=True)
            if not tree or not tree[1]:
                evidence = self.check_foreground(req, allow_overlay=False, active_application=active_application,
                                                 alert_clear=True, source_tree=tree) if verify else {}
                return dict(status='CLEAR', **evidence)
        if req.get('checkOnly'):
            raise TapRefused('ALERT_PRESENT', alertKind='not-inspected')
        lines = alert.splitlines() if isinstance(alert, str) else []
        try:
            return self.verified_alert(req, lines, tree)
        except TapRefused:
            raise
        except wda_errors + (ET.ParseError,):
            raise TapRefused('ALERT_PRESENT', **alert_summary(lines, req['name'])) from None

    def alias_contacts(self, req, tree):
        # iOS 18.5 can expose this sheet in SpringBoard source while the alert
        # endpoint says no such alert. Never use source alone to identify it.
        roots, alerts = tree
        if len(roots) != 1 or len(alerts) != 1:
            raise TapRefused('ALERT_PRESENT', alertKind='unverified-owner')
        source_app, alert, _, lines, labels = alerts[0]
        title, *body = lines or ['']
        summary = alert_summary(lines, req['name'])

        def refuse():
            raise TapRefused('ALERT_PRESENT', **summary)

        root_name = source_app.get('name')
        if (root_name is None or root_name.strip() not in ('', 'SpringBoard', 'com.apple.springboard')
                or exact_permission_kind(title, req['name'], ('contacts',)) != 'contacts'
                or not all(isinstance(label, str) for label in labels)
                or len(labels) != 2 or labels.count('Continue') != 1
                or not any(label in ("Don't Allow", 'Don’t Allow') for label in labels)
                or blocked_kind(' '.join([*lines, *labels])) or test_prompt_block(title, body, labels)
                or any(node.tag in ('XCUIElementTypeTextField', 'XCUIElementTypeSecureTextField',
                                    'XCUIElementTypeTextView', 'XCUIElementTypeSearchField') for node in alert.iter())):
            refuse()
        apps = self.call('/wda/apps/list')
        active = self.call('/wda/activeAppInfo')
        if (not isinstance(apps, list) or len(apps) != 1 or not isinstance(apps[0], dict)
                or apps[0].get('bundleId') != 'com.apple.springboard'
                or type(apps[0].get('pid')) is not int or apps[0]['pid'] <= 0
                or not isinstance(active, dict) or active.get('bundleId') != apps[0]['bundleId']
                or type(active.get('pid')) is not int or active['pid'] != apps[0]['pid']
                or self.call('/wda/locked') is not False):
            refuse()
        handle = self.alert_control(root_name, alert.tag, title, 'Continue')
        if not handle:
            refuse()
        proof = hashlib.sha256(json.dumps([apps[0]['pid'], req['bundle'], req['pid'], req['launchedAtMs'],
                                          root_name, alert.tag, handle, lines, labels]).encode('ascii')).hexdigest()
        return dict(proof=proof, handle=handle, kind='contacts', button='Continue', buttons=labels, testPrompt=True,
                    alertTitle=summary['alertTitle'], alertText=summary['alertText'])

    def chosen_test_prompt(self, req, lines, labels):
        title, *body = lines or ['']
        if not title or test_prompt_block(title, body, labels) or foreign_permission_title(title, req['name']):
            return 'unverified-prompt', None
        kinds = ('camera', 'microphone', 'local-network', 'photos', 'notifications', 'bluetooth', 'contacts', 'calendar')
        kind = ('location' if exact_location_title(title, req['name'])
                else exact_permission_kind(title, req['name'], kinds))
        if kind and req.get('button') in permission_denials:
            # An explicit refusal of our own app's recognized permission.
            return kind, req['button'] if labels.count(req['button']) == 1 else None
        if req.get('dismiss'):
            # Refuse only a recognized permission of our own app, by its one denial button.
            kind = kind or exact_permission_kind(title, req['name'], ('tracking', 'motion', 'speech-recognition'))
            denials = [label for label in labels if label in permission_denials + (tracking_denials if kind == 'tracking' else ())]
            return kind or 'test-prompt', denials[0] if kind and len(denials) == 1 else None
        if kind in broad_grants and not promo_prompt(title, body):
            choices = broad_grants[kind]
            if kind == 'location' and req.get('button') is None:
                # Turn Precise on first; the prompt stays up for the grant itself.
                choices = precise_off + choices
            for choice in choices:
                if choice in labels:
                    return kind, choice if labels.count(choice) == 1 and req.get('button') in (None, choice) else None
        return kind or 'test-prompt', test_prompt_button(title, body, labels, req.get('button'))

    def springboard_prompt(self, req, lines, labels, apps):
        # WDA 10.2.1's named alert action prefers the system alert. Corroborate
        # the single live SpringBoard PID with the automatic selector so it
        # cannot fall back to an alert supplied by a foreground app.
        springboard = apps[0]
        active = self.call('/wda/activeAppInfo')
        if (not isinstance(active, dict) or active.get('bundleId') != springboard['bundleId']
                or type(springboard.get('pid')) is not int or springboard['pid'] <= 0
                or type(active.get('pid')) is not int or active['pid'] != springboard['pid']
                or self.call('/wda/locked') is not False):
            raise TapRefused('ALERT_PRESENT', reason='SpringBoard selection or unlocked state was not verified')
        kind, button = self.chosen_test_prompt(req, lines, labels)
        summary = alert_summary(lines, req['name'])
        if test_prompt_block(lines[0] if lines else '', lines[1:], labels) == 'credential-entry':
            summary.update(alertTitle='[MASKED]', alertText='[MASKED]')
        if not button:
            raise TapRefused('ALERT_PRESENT', **summary, buttons=labels, reason='test prompt has no permitted control')
        proof = hashlib.sha256(json.dumps([springboard['pid'], req['bundle'], req['pid'], req['launchedAtMs'],
                                          kind, button, lines, labels], ensure_ascii=True).encode('ascii')).hexdigest()
        return dict(proof=proof, springboardEndpoint=True, testPrompt=True, kind=kind, button=button, buttons=labels,
                    alertTitle=summary['alertTitle'], alertText=summary['alertText'])

    def verified_alert(self, req, lines, tree=None):
        bundle, pid, name = req['bundle'], req.get('pid'), req['name']
        transferred, borrowed = req.get('transferPermission'), req.get('borrowedPermission')
        own_dvt = req.get('ownDvtPermission')
        scoped = transferred or borrowed or own_dvt
        source_only = tree is not None
        if source_only and len(tree[1]) == 1:
            lines = tree[1][0][3]
        summary = alert_summary(lines, name)
        reported_buttons = labels = self.buttons()
        def refuse(kind='unverified-owner', **details):
            raise TapRefused('ALERT_PRESENT', alertKind=kind, alertTitle=summary['alertTitle'], alertText=summary['alertText'], buttons=labels, **details)

        apps = self.call('/wda/apps/list')
        springboard = 'com.apple.springboard'
        def source_refused(reason):
            refuse(**({'reason': reason} if scoped else {}))

        if not isinstance(apps, list) or any(not isinstance(app, dict) for app in apps):
            source_refused('WDA active application list unverified')
        app_prompt = (req.get('testPrompt') and len(apps) == 1 and apps[0].get('bundleId') == bundle
                      and type(apps[0].get('pid')) is int and apps[0]['pid'] == pid)
        if req.get('springboardEndpoint') and len(apps) == 1 and apps[0].get('bundleId') == springboard:
            return self.springboard_prompt(req, lines, labels, apps)
        if req.get('namedSystemOnly'):
            refuse(reason='launch can verify only the named SpringBoard alert without an app snapshot')
        if scoped and not app_prompt:
            # The permission can be above the lease project's own app rather than
            # its requester. Attribute it by exact title and unique installed name.
            if any(not isinstance(app.get('bundleId'), str) or not app['bundleId']
                   or type(app.get('pid')) is not int or app['pid'] <= 0 for app in apps):
                source_refused('WDA active application identity unverified')
        elif not app_prompt:
            front = any(app.get('bundleId') == bundle and type(app.get('pid')) is int and app['pid'] == pid for app in apps)
            # Classic WDA can report SpringBoard alone. Any non-system entry still
            # has to be the exact leased app and PID, as on the modern route.
            if not front and not (req.get('pinnedDvt') and len(apps) == 1):
                refuse(summary['alertKind'], reason='approved app not frontmost', **self.foreground_evidence(
                    bundle, apps, None, dict(present=True, kind=summary['alertKind'], buttons=labels), req.get('launchedAtMs')))
            if len(apps) != (2 if front else 1):
                refuse()
        if not app_prompt and sum(app.get('bundleId') == springboard and type(app.get('pid')) is int and app['pid'] > 0 for app in apps) != 1:
            source_refused('WDA active application list does not identify a unique SpringBoard')
        if self.call('/wda/locked') is not False:
            source_refused('iOS lock state is not verified as unlocked')
        if scoped and not app_prompt:
            active = self.call('/wda/activeAppInfo')
            system_pid = next(app['pid'] for app in apps if app['bundleId'] == springboard)
            if (not isinstance(active, dict) or active.get('bundleId') != springboard
                    or type(active.get('pid')) is not int or active['pid'] != system_pid):
                source_refused('WDA automatic display selection does not identify SpringBoard')
        # Use the session's actual source, not an app-local dialog or a title
        # inferred from the global alert endpoint alone.
        root_apps, alerts = tree if source_only else self.read_source_alerts(sheets=scoped or req.get('testPrompt'))
        allowed_roots = (name, bundle) if app_prompt else ('SpringBoard', springboard)
        mixed = len(root_apps) != 1 or root_apps[0].get('name') not in allowed_roots
        if mixed and (app_prompt or not (scoped and req.get('mixedPermissionTree'))):
            source_refused('WDA source is not the SpringBoard application tree')
        # The WDA selector must independently identify the system PID even if
        # the permission is projected into an app tree or absent at /alert/text.
        if len(alerts) != 1 or not alerts[0][0].get('name'):
            source_refused('WDA source does not identify one visible system alert')
        source_app, alert, visible, text, labels = alerts[0]
        if not all(isinstance(label, str) for label in labels):
            source_refused('alert labels are unverified')
        if (mixed or own_dvt or source_only and reported_buttons) and sorted(labels) != sorted(reported_buttons):
            source_refused('alert buttons in app tree disagree with WDA system alert readback')
        # XML attributes may fold newlines between body paragraphs. On the
        # mixed surface still require the exact standalone title and body words.
        agree = text == lines or (mixed and text[:1] == lines[:1] and ' '.join(text[1:]) == ' '.join(lines[1:]))
        if not lines or not lines[0] or not agree or text.count(lines[0]) != 1:
            refuse(summary['alertKind'], **({'reason': 'alert text in app tree disagrees with WDA system alert readback'} if mixed else {}))
        title, *body = lines
        precise = [n for n in visible if n.tag == 'XCUIElementTypeSwitch' and n.get('value') == '0'
                   and n.get('label') in ('Precise Location', 'Precise', '精确位置')]
        if scoped:
            requested = req.get('button')
            kind, button = classify_scoped_permission(title, labels, name, body, None if own_dvt else requested,
                                                      borrowed=borrowed, pair_only=mixed or transferred or own_dvt or source_only)
            if own_dvt and requested is not None and requested != button:
                button = None
        else:
            kind, button = classify_alert(title, labels, name, req['dismiss'], body, req.get('button'))
        test_prompt = bool(req.get('testPrompt') and not transferred and not borrowed)
        if test_prompt:
            blocked = test_prompt_block(title, body, labels)
            if blocked or foreign_permission_title(title, name):
                if blocked == 'credential-entry':
                    summary.update(alertTitle='[MASKED]', alertText='[MASKED]')
                refuse(blocked_kind('\n'.join((title, *body, *labels))) or blocked or 'unverified-owner')
            if app_prompt or not button or promo_prompt(title, body):
                kind, button = self.chosen_test_prompt(req, lines, labels)
        if req.get('pinnedDvt') and not scoped and not test_prompt:
            declared = req.get('grant')
            default_kinds = ('microphone', 'camera', 'photos', 'photos-full-access', 'local-network',
                             'notifications', 'tracking', 'contacts', 'location', 'open-in', 'paste')
            granted = default_kinds if declared is True else declared if isinstance(declared, list) else ()
            quoted = r'["“「]([^"”」]+)["”」]'
            if (kind not in granted or any(quoted_app != name for line in body for quoted_app in re.findall(quoted, line))
                    or (kind in ('open-in', 'paste') and any(line.strip() for line in body))
                    or (kind == 'photos' and button in ('Allow Full Access', 'Allow Access to All Photos', '允许完全访问', '允许访问所有照片') and 'photos-full-access' not in granted)):
                refuse(kind, reason='outside the pinned iOS 16 alert scope')
        if source_only and kind not in ('camera', 'microphone'):
            source_refused('WDA alert endpoint did not corroborate this permission type')
        control = 'XCUIElementTypeButton'
        if kind == 'location' and precise and not mixed and (button or not scoped) and not req.get('button') and not req['dismiss']:
            if len(precise) != 1:
                refuse(kind)
            control, button = precise[0].tag, precise[0].get('label')
        if not button or any(node.tag in ('XCUIElementTypeTextField', 'XCUIElementTypeSecureTextField',
                                         'XCUIElementTypeTextView', 'XCUIElementTypeSearchField') for node in alert.iter()):
            refuse(kind)
        if kind == 'open-in' and req.get('proof') and req.get('openInTargetVerified') is not True:
            refuse(kind, reason='open-in destination not verified by installed-app inventory')
        handle = self.alert_control(source_app.get('name'), alert.tag, title, button, control)
        if not handle:
            refuse(kind)
        proof = hashlib.sha256(json.dumps([apps, source_app.get('name'), alert.tag, source_only, handle, kind, button, lines, labels], ensure_ascii=True).encode('ascii')).hexdigest()
        return dict(proof=proof, handle=handle, kind=kind, button=button, buttons=labels, testPrompt=test_prompt,
                    alertText=summary['alertText'], alertTitle=title[:256])


def run_alert(target, session, request, width, height):
    status = 'IOS_TAP_UNAVAILABLE'
    stage = 'foreground-readback' if request.get('foregroundOnly') else 'alert-readback'
    try:
        marker = request.get('runnerMarker')
        # Modern launch checks already calibrated this bound session before the
        # app started. Foreground and alert checks use no display coordinates;
        # they still verify the runner, session settings and current app/alert.
        calibrate = request.get('pinnedDvt') is True
        with usb_wda(SystemAlert, target, session, width, height, calibrate=calibrate, runner=request['runnerBundle'],
                     runner_marker=marker, tool_lookup=request.get('toolLookup')) as client:
            if request.get('foregroundOnly'):
                active_application = client.alert_binding(request)
                client.check_foreground(request, allow_overlay=True, active_application=active_application)
                return dict(status='FOREGROUND_READY')
            evidence = {}
            after_click = request.get('postSystemAlert') is True
            if request.get('appListClearance') if after_click else request.get('systemPromptOnly'):
                client.alert_binding(request)
                clear, evidence = client.system_prompt_state(request, wait=2 if after_click else 0)
                if clear:
                    return dict(status='CLEAR', **evidence)
                # Only SpringBoard's own prompt may continue to the alert proof.
                # After a click, SpringBoard must be alone, or the alert read
                # below could fall through to the app's tree.
                kinds = [row['kind'] for row in evidence['foregroundReadback']['activeApps']]
                if 'springboard' not in kinds or after_click and kinds != ['springboard']:
                    raise TapRefused('FOREGROUND_MISMATCH', **evidence)
            if request.get('alertTextOnly') or request.get('postSystemAlert'):
                # Observe the alert without taking a snapshot of the animating app.
                fallback = request.get('clearanceFallback') is True
                text = client.request(client.session + '/alert/text', bound=client.strict_session,
                                      no_alert_ok=True, timeout=4 if fallback else 1.5)
                if text is not no_alert:
                    return dict(status='ALERT_PRESENT')
                # The fallback needs identity and unlock, not an unobstructed
                # app tree or a UI-idle check. Require it even for standalone alert.
                if fallback or request.get('verifyForeground'):
                    try:
                        evidence = client.check_foreground(request, allow_overlay=False, active_application='auto', alert_clear=True)
                    except TapRefused:
                        with client.prefer_owned_foreground(request['bundle'], request.get('allowSpringboardLag'),
                                                            alert_clear=True) as recovered:
                            if not recovered:
                                raise
                            evidence = client.recovered_foreground(request['bundle'], request['pid'], client.call('/wda/apps/list'),
                                                                   client.call('/wda/locked'))
                            evidence['foregroundReadback']['alert'] = dict(present=False, source='wda-alert-text')
                return dict(status='CLEAR', **evidence)
            first = client.sample_alert(request)
            if first.get('status') == 'CLEAR':
                if request.get('systemPromptOnly'):
                    # SpringBoard was active yet had no alert element. It can stay
                    # listed briefly after a prompt, or be hosting a full page.
                    clear, evidence = client.system_prompt_state(request, wait=2)
                    evidence['foregroundReadback']['alert']['endpoint'] = 'NO_SUCH_ALERT'
                    return dict(status='CLEAR' if clear else 'SCREEN_UNVERIFIED', **evidence)
                return first
            time.sleep(0.3)
            second = client.sample_alert(request)
            if first != second or request.get('proof', first['proof']) != first['proof']:
                raise TapRefused('ALERT_PRESENT', alertKind=first['kind'], alertTitle=first['alertTitle'],
                                 alertText=first['alertText'], buttons=first['buttons'])
            receipt = {name: first[name] for name in ('proof', 'kind', 'button')}
            if not request.get('proof'):
                if request.get('screenshot'):
                    receipt['png'] = client.call('/screenshot')
                return dict(status='READY', alertTitle=first['alertTitle'], alertText=first['alertText'],
                            buttons=first['buttons'], testPrompt=first.get('testPrompt', False),
                            springboardEndpoint=first.get('springboardEndpoint', False), **receipt)
            status = 'ALERT_UNVERIFIED'
            if first.get('springboardEndpoint'):
                client.call('/alert/accept', {'name': first['button']})
            else:
                client.call('/element/' + first['handle'] + '/click', {})
            return dict(status='HANDLED', **receipt)
    except TapRefused as exc:
        if exc.result['status'] == 'IOS_TAP_UNAVAILABLE':
            return dict(exc.result, stage=stage)
        return exc.result
    except WdaUnavailable as exc:
        return readback_failure(exc, stage)
    except wda_errors + (ET.ParseError,) as exc:
        return dict(status=status, lastReadback=readback_failure(exc, stage))


def observe_bound(target, session, request, width, height):
    op, bundle = request['op'], request['bundle']
    issue, stage = 'WDA_UNAVAILABLE', 'usb-forward'
    try:
        # Use the existing USB-bound session. Only a managed tree can scope
        # its selector to a separately verified foreground app.
        with usb_wda(TestTap, target, session, width, height, bootstrap=True, tool_lookup=request.get('toolLookup')) as client:
            stage = 'runner-status'
            status = client.verify_runner(request['runnerBundle'], request.get('runnerMarker'))
            issue, stage = 'WDA_SESSION_UNAVAILABLE', 'session-readback'
            if op == 'status' and not session:
                session = status.get('sessionId')
                if not isinstance(session, str) or not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}', session):
                    raise InvalidSession('WDA did not report an active session')
                client = TestTap(client.proxy, client.port, session, width, height)
            try:
                client.binding(bundle)
            except TapRefused:
                raise InvalidSession('WDA session settings are not safe for observation') from None
            if op == 'status':
                if request.get('calibrate'):
                    issue, stage = 'WDA_UNAVAILABLE', 'display-calibration'
                    calibrate_display(client)
                    return dict(status='PASS', session=session, readiness=client.readiness)
                return dict(status='PASS', session=session)

            evidence = {}
            selected_alert = no_alert

            def focus(expected, capture_stage):
                nonlocal evidence, selected_alert
                apps = client.call('/wda/apps/list')
                front = apps[0] if isinstance(apps, list) and len(apps) == 1 else None
                locked = client.call('/wda/locked')
                if recovered:
                    evidence = client.recovered_foreground(bundle, expected, apps, locked)
                    selected_alert = client.call('/alert/text', no_alert_ok=True)
                    return expected
                if (not isinstance(front, dict) or front.get('bundleId') != bundle
                        or type(front.get('pid')) is not int or front['pid'] <= 0
                        or (expected is not None and front['pid'] != expected)
                        or locked is not False):
                    mismatch = client.mismatch_evidence(bundle, apps, locked, request.get('name', ''))
                    if op == 'screenshot':
                        mismatch['captureStage'] = capture_stage
                    raise TapRefused('FOREGROUND_MISMATCH', **mismatch)
                return front['pid']

            issue = 'UI_DUMP_UNAVAILABLE' if op == 'tree' else 'UNVERIFIED_CAPTURE'
            stage = 'bound-' + op
            with client.prefer_owned_foreground(bundle, op == 'tree' and request.get('allowSpringboardLag')) as recovered:
                pid = focus(request.get('pid'), 'before')
                first_alert = selected_alert
                if op == 'tree':
                    root = ET.fromstring(client.read_source())
                    result = owned_tree(root, bundle, ios=True)
                    if recovered:
                        apps, dialogs = source_alerts(root, sheets=True)
                        if (len(apps) != 1 or apps[0].get('name') not in (bundle, *request['ownedNames'])
                                or apps[0].get('bundleId', bundle) != bundle):
                            raise TapRefused('FOREGROUND_MISMATCH', **evidence)
                        # The scoped selector can expose the app's own alert,
                        # which the automatic SpringBoard selector could not see.
                        if first_alert is not no_alert:
                            lines = dialogs[0][3] if len(dialogs) == 1 else []
                            if (not lines or lines[0] != 'Updates to our Terms' or not isinstance(first_alert, str)
                                    or ' '.join(first_alert.split()) != ' '.join(' '.join(lines).split())):
                                raise TapRefused('ALERT_PRESENT', **evidence)
                    if not result['ownedRoot']:
                        raise TapRefused('FOREGROUND_MISMATCH', **client.mismatch_evidence(
                            bundle, client.call('/wda/apps/list'), client.call('/wda/locked'), request.get('name', '')))
                    windows = [n for n in result['hierarchy'] if n['type'] == 'XCUIElementTypeWindow' and n['visible']]
                    result['window'] = (windows[0]['id'] or 'window@' + windows[0]['path']) if len(windows) == 1 else None
                else:
                    png = client.request(client.session + '/screenshot', bound=True, max_bytes=20 * 1024 * 1024)
                    if not isinstance(png, str) or not base64.b64decode(png, validate=True).startswith(b'\x89PNG\r\n\x1a\n'):
                        raise ReadbackError('WDA did not return a PNG')
                    result = dict(png=png)
                focus(pid, 'after')
                if selected_alert != first_alert:
                    raise TapRefused('ALERT_PRESENT', **evidence)
                return dict(status='PASS', pid=pid, readiness=client.readiness, **result, **evidence)
    except TapRefused as exc:
        return exc.result
    except RunnerMismatch as error:
        receipt = readback_failure(error, stage) if op == 'status' else {}
        return dict(receipt, status='RUNNER_IDENTITY_MISMATCH')
    except InvalidSession as error:
        receipt = readback_failure(error, stage) if op == 'status' else {}
        return dict(receipt, status='WDA_SESSION_UNAVAILABLE')
    except wda_errors + (ET.ParseError, RecursionError) as error:
        if op == 'status':
            return dict(readback_failure(error, 'bound-readback' if stage == 'session-readback' else stage), status=issue)
        failure = readback_failure(error, stage)
        return dict(status=issue, reason='bound WDA observation unavailable', stage=stage,
                    reasonCode=failure['reasonCode'], lastReadback=failure)


def readback_failure(error, stage):
    if getattr(error, 'reason_code', None):
        code = error.reason_code
    elif isinstance(error, RunnerMismatch):
        code = 'RUNNER_IDENTITY_MISMATCH'
    elif isinstance(error, InvalidSession):
        code = 'SESSION_STALE'
    elif isinstance(error, (socket.timeout, TimeoutError)):
        code = 'ENDPOINT_TIMEOUT'
    elif isinstance(error, FileNotFoundError):
        code = 'HOST_TOOL_MISSING'
    elif isinstance(error, ConnectionError):
        code = 'ENDPOINT_UNREACHABLE'
    elif isinstance(error, http.client.HTTPException):
        code = 'WDA_HTTP_PROTOCOL_ERROR'
    elif isinstance(error, OSError):
        code = 'WDA_OS_ERROR'
    elif isinstance(error, WdaUnavailable):
        code = 'RUNNER_READBACK_UNAVAILABLE'
    elif isinstance(error, (ValueError, KeyError, TypeError, AttributeError)):
        code = 'INVALID_WDA_RESPONSE'
    else:
        code = 'BOUND_READBACK_FAILED'
    reason = str(error) if isinstance(error, ReadbackError) else code
    result = dict(status='WDA_UNAVAILABLE', reasonCode=code, stage=getattr(error, 'stage', stage), reason=reason,
                  exceptionType=type(error).__name__, osErrno=getattr(error, 'errno', None))
    if getattr(error, 'endpoint', None):
        result['endpoint'] = error.endpoint
    if getattr(error, 'last_readback', None):
        result['lastReadback'] = error.last_readback
    return result


def prepared_xctest_command(tool, target, config):
    # The installed CLI's interpreter owns its isolated pymobiledevice3 package.
    # Do not fall back to its xcuitest subcommand: it would query the app again.
    import os
    import shutil
    try:
        with open(tool, 'rb') as launcher:
            line = launcher.readline(1024).decode('utf-8').strip()
        match = re.fullmatch(r'#!(/[^\s]*/python[0-9.]*)', line)
        if match:
            interpreter = match[1]
        elif line == '#!/usr/bin/env python3':
            interpreter = shutil.which('python3')
        else:
            interpreter = None
        if not interpreter or not os.access(interpreter, os.X_OK):
            raise OSError('pymobiledevice3 interpreter unavailable')
    except (OSError, ValueError):
        raise SessionFailure('WDA_START_FAILED', 'xctest', 'prepared XCTest needs a supported pymobiledevice3 Python launcher',
                             reasonCode='XCTEST_PYTHON_UNAVAILABLE') from None
    return [interpreter, '-B', '-c', config['xctestSource'], target, json.dumps(config['runnerApp'])]


def manage_session(tool, target, override, config, width, height):
    import os
    import signal
    runner = config['runner']
    import tempfile
    with tempfile.TemporaryFile() as errors, usb_wda(BoundWda, target, '', width, height, bootstrap=True, tool_lookup=config.get('toolLookup')) as client:
        if config.get('pinnedDvt'):
            if not config['legacy'] or not config['cold'] or override:
                raise SessionFailure('IOS_WDA_DVT_START_FAILED', 'runner-bind', 'managed iOS 16 runner must start cold')
            try:
                with dvt_wda_session(client, tool, target, runner) as (session, marker):
                    print(json.dumps(dict(session=session, marker=marker)), flush=True)
                    sys.stdin.read(1)
            except TapRefused as exc:
                raise SessionFailure(exc.result['status'], 'runner-bind', 'pinned iOS 16 XCTest session could not be verified') from None
            return
        process = None
        try:
            if config['cold']:
                transport = ['--udid', target, '--no-mobdev2']
                if not config['legacy']:
                    transport += ['--userspace']
                env = {k: v for k, v in os.environ.items() if not k.startswith('PYMOBILEDEVICE3_') and k != 'USBMUXD_SOCKET_ADDRESS'}
                try:
                    command = (prepared_xctest_command(tool, target, config) if config.get('runnerApp') else
                               [tool, 'developer', 'dvt', 'xcuitest', *transport, '--env', 'USE_PORT=8100',
                                '--env', 'USE_IP=127.0.0.1', '--env', 'WDA_PRODUCT_BUNDLE_IDENTIFIER=' + runner, runner])
                    pass_fds = ()
                    if config.get('runnerApp'):
                        # Only the scoped launch PID crosses this descriptor;
                        # the XCTest child's ordinary stdout stays discarded.
                        pid_fd = os.dup(sys.stdout.fileno())
                        pass_fds = (pid_fd,)
                        command.append(str(pid_fd))
                    try:
                        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=errors, env=env, pass_fds=pass_fds)
                    finally:
                        for fd in pass_fds:
                            os.close(fd)
                except OSError:
                    raise SessionFailure('WDA_START_FAILED', 'xctest', 'could not start the XCTest launcher', reasonCode='XCTEST_SPAWN_FAILED') from None
            deadline = time.monotonic() + 25
            prepared = bool(config.get('runnerApp'))
            dispatched = not prepared
            while True:
                if process and process.poll() is not None:
                    errors.seek(0)
                    diagnostic = errors.read(65536).decode('utf-8', errors='replace')
                    reason = 'XCTest exited before WDA was ready'
                    reason_code = 'XCTEST_EXITED'
                    if 'No such option' in diagnostic or 'Usage:' in diagnostic:
                        reason = 'XCTest command rejected its arguments'
                        reason_code = 'XCTEST_ARGUMENTS_REJECTED'
                    elif re.search(r'\bENOSPC\b|no space left on device|\bNSFileWriteOutOfSpaceError\b|'
                                   r'\bNSPOSIXErrorDomain\s+Code=28\b|\bNSCocoaErrorDomain\s+Code=640\b', diagnostic, re.I):
                        reason = 'XCTest reported insufficient space; the failing volume is unverified'
                        reason_code = 'XCTEST_NO_SPACE'
                    elif 'tunnel' in diagnostic.lower():
                        reason = 'XCTest device tunnel unavailable'
                        reason_code = 'XCTEST_TUNNEL_UNAVAILABLE'
                    elif 'trust' in diagnostic.lower() or 'provision' in diagnostic.lower():
                        reason = 'XCTest developer trust or provisioning unavailable'
                        reason_code = 'XCTEST_TRUST_OR_PROVISIONING_UNAVAILABLE'
                    safe = '\n'.join('[sensitive XCTest diagnostic omitted]' if re.search(
                        r'password|passwd|secret|token|api_?key|access_?key|credential|auth|key|账号密码|密码|口令|密钥|令牌', line, re.I)
                        else line for line in diagnostic.splitlines())[-2048:]
                    raise SessionFailure('WDA_START_FAILED', 'xctest', reason, reasonCode=reason_code, exitCode=process.returncode, diagnostic=safe)
                if not dispatched:
                    # The marker is written after the PID was published on the
                    # control descriptor; never bind to an endpoint before it.
                    dispatched = b'WDA_XCTEST_LAUNCHED\n' in os.pread(errors.fileno(), 65536, 0)
                    if not dispatched:
                        if time.monotonic() >= deadline:
                            raise SessionFailure('WDA_START_FAILED', 'xctest', 'prepared XCTest runner launch was not verified',
                                                 reasonCode='XCTEST_LAUNCH_UNVERIFIED') from None
                        time.sleep(0.2)
                        continue
                try:
                    if process:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise TimeoutError()
                        status = client.verify_runner(runner, timeout=min(4, remaining))
                    else:
                        status = wait_runner_status(client, runner)
                    break
                except RunnerMismatch:
                    raise SessionFailure('RUNNER_IDENTITY_MISMATCH', 'runner-status', 'WDA status does not match the registered runner bundle') from None
                except (ReadbackError, OSError, http.client.HTTPException) as exc:
                    # An exit during the last status request may explain the
                    # failed read. Prefer the XCTest exit diagnosis if present.
                    if process and process.poll() is not None:
                        continue
                    remaining = deadline - time.monotonic()
                    if not process or remaining <= 0.25:
                        raise SessionFailure('WDA_START_FAILED', 'runner-status', 'Registered XCTest runner did not become ready', reasonCode='RUNNER_NOT_READY',
                                             lastReadback=readback_failure(exc, 'runner-status')) from None
                    time.sleep(0.25)
            def checked(session):
                if not isinstance(session, str) or not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}', session):
                    raise WdaUnavailable('WDA session unavailable')
                return session

            idle_free = config.get('idleFree') is True
            prepared = bool(config.get('runnerApp'))
            no_idle = idle_free or prepared
            session_stage = 'prelaunch-session' if idle_free else 'session'

            def create():
                capabilities = {'shouldTerminateApp': False, 'forceAppLaunch': False}
                if no_idle:
                    capabilities.update(shouldWaitForQuiescence=False, **no_idle_settings)
                response = client.request('/session', {'capabilities': {'alwaysMatch': capabilities}}, envelope=True)
                return checked(response.get('sessionId') or response['value'].get('sessionId'))

            def configure(session):
                settings = {'defaultActiveApplication': 'auto', 'autoClickAlertSelector': '', 'defaultAlertAction': ''}
                if prepared:
                    settings['respectSystemAlerts'] = True
                # WDA 10.2.1 accepts waitForIdleTimeout during session create,
                # but animationCoolOffTimeout is only applied via settings.
                if no_idle:
                    settings.update(no_idle_settings)
                reply = client.request('/session/' + checked(session) + '/appium/settings', {'settings': settings}, envelope=no_idle)
                if no_idle and reply.get('sessionId') != session:
                    raise InvalidSession('settings response did not match the new session')

            try:
                session = override or status.get('sessionId')
                if no_idle and (not config['cold'] or session):
                    raise SessionFailure('WDA_SESSION_UNAVAILABLE', session_stage, 'idle-free mode requires a fresh owned runner and session',
                                         reasonCode='WDA_IDLE_FREE_REQUIRES_FRESH_RUNNER')
                if override:
                    checked(session)
                elif not session:
                    session = create()
                    configure(session)
                else:
                    try:
                        configure(session)
                    except InvalidSession:
                        session = create()
                        configure(session)
            except SessionFailure:
                raise
            except (ReadbackError, OSError, http.client.HTTPException, ValueError, KeyError, TypeError) as error:
                if no_idle:
                    raise SessionFailure('WDA_SESSION_UNAVAILABLE', session_stage, 'could not create and configure the idle-free session',
                                         reasonCode='SESSION_BIND_FAILED', lastReadback=readback_failure(error, session_stage)) from None
                raise SessionFailure('WDA_SESSION_UNAVAILABLE', 'session', 'Registered WDA runner could not bind a session',
                                     reasonCode='SESSION_BIND_FAILED', lastReadback=readback_failure(error, 'session')) from None
            print(session, flush=True)
            sys.stdin.read(1)
        finally:
            if process and process.poll() is None:
                process.send_signal(signal.SIGINT)
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


if __name__ == '__main__':
    if len(sys.argv) < 2 or sys.argv[1] in ('-h', '--help'):
        print('Usage: device-wda.py TARGET ... (internal helper of scripts/device.mjs; do not call directly)')
        sys.exit(0)
    try:
        if sys.argv[-1] == 'session':
            manage_session(sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4]), int(sys.argv[5]), int(sys.argv[6]))
            sys.exit(0)
        if sys.argv[-1] == 'runner-status':
            target, runner, width, height = sys.argv[1:5]
            lookup = sys.argv[5] if len(sys.argv) > 6 else None
            with usb_wda(BoundWda, target, '', int(width), int(height), bootstrap=True, tool_lookup=lookup) as client:
                client.verify_runner(runner)
            sys.exit(0)
        args = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
        if sys.argv[6:] == ['tap']:
            print(json.dumps(run_tap(*args)))
        elif sys.argv[6:] == ['interaction']:
            print(json.dumps(wda_interaction(*args)))
        elif sys.argv[6:] == ['observe']:
            print(json.dumps(observe_bound(*args)))
        elif sys.argv[6:] == ['alert']:
            print(json.dumps(run_alert(*args)))
        else:
            run(*args)
    except SessionFailure as error:
        print(json.dumps(error.result), flush=True)
        sys.exit(1)
    except wda_errors as error:
        print(json.dumps(readback_failure(error, 'runner-bind')), flush=True)
        sys.exit(1)
