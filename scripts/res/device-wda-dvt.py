"""Bootstrap hook for device-wda.py; never used by the Settings adapter."""

from contextlib import contextmanager
import os
import signal
import uuid


@contextmanager
def dvt_wda_session(client, tool, target, runner):
    # Do not inherit an alternate device discovery or usbmux transport.
    env = {name: value for name, value in os.environ.items()
           if not name.startswith('PYMOBILEDEVICE3_') and name != 'USBMUXD_SOCKET_ADDRESS'}
    marker = runner + '.run.' + uuid.uuid4().hex
    command = [tool, 'developer', 'dvt', 'xcuitest', '--udid', target, '--no-mobdev2',
               '--timeout', '85', '--env', 'USE_IP=127.0.0.1', '--env', 'USE_PORT=8100',
               '--env', 'WDA_PRODUCT_BUNDLE_IDENTIFIER=' + marker, runner]
    try:
        process = subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError as exc:
        raise TapRefused('IOS_WDA_DVT_START_FAILED') from exc

    try:
        try:
            deadline = time.monotonic() + 18
            while time.monotonic() < deadline:
                if process.poll() is not None or client.proxy.poll() is not None:
                    raise ReadbackError('runner or forward exited')
                try:
                    status = client.request('/status', envelope=True)
                except (OSError, http.client.HTTPException):
                    time.sleep(0.2)
                    continue
                value = status.get('value', {})
                if (status.get('sessionId') or value.get('ready') is not True
                        or value.get('build', {}).get('productBundleIdentifier') != marker
                        or not re.fullmatch(r'16(?:\.\d+){1,2}', value.get('os', {}).get('version', ''))):
                    raise ReadbackError('WDA endpoint is not this iOS 16 launch')
                break
            else:
                raise ReadbackError('WDA readiness timed out')

            # A new WDA session replaces the current one, so never create it
            # on an already occupied or unverified runner.
            if process.poll() is not None or client.proxy.poll() is not None:
                raise ReadbackError('WDA runner or forward exited before session creation')
            response = client.request('/session', {'capabilities': {'alwaysMatch': {
                'shouldTerminateApp': False, 'forceAppLaunch': False,
            }}}, envelope=True)
            outer = response.get('sessionId')
            inner = response['value'].get('sessionId')
            if outer is not None and inner is not None and outer != inner:
                raise ReadbackError('WDA session identifiers disagree')
            session = outer if outer is not None else inner
            if not isinstance(session, str) or not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}', session):
                raise ReadbackError('WDA did not return a usable session')
            bound = BoundWda(client.proxy, client.port, session, client.width, client.height)
            bound.strict_session = True
            bound.call('/appium/settings', {'settings': {
                # Pinning the app here can hide a SpringBoard permission alert
                # behind an app that still reports RunningForeground.
                'defaultActiveApplication': 'auto',
                'autoClickAlertSelector': '',
                'defaultAlertAction': '',
            }})
        except wda_errors + (AttributeError,) as exc:
            raise TapRefused('IOS_WDA_DVT_START_FAILED') from exc
        yield session, marker
    finally:
        # Keep both descendants in the kit's watched process group. SIGINT
        # allows XCTest to unwind; the controller reads the runner PID back.
        if process.poll() is None:
            process.send_signal(signal.SIGINT)
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
