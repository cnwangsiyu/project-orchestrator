"""Offline retry-budget regression: no USB, HTTP server or real sleeping."""
import importlib.util
from pathlib import Path
from unittest.mock import Mock, patch
import socket

spec = importlib.util.spec_from_file_location('wda', Path(__file__).parents[2] / 'res/device-wda.py')
wda = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wda)


def scenario(listener_after=0, failures=0, bootstrap=False, verify_fails=False):
    clock = [0.0]
    probes, requests = [], []
    proxy = Mock(pid=123)
    proxy.poll.return_value = None

    def advance(seconds):
        clock[0] += seconds

    def owns(*args):
        probes.append(clock[0])
        return len(probes) > listener_after

    class Client(wda.BoundWda):
        def verify_runner(self, bundle):
            assert bundle == 'fixture.runner'
            if verify_fails:
                advance(4)
                raise ConnectionResetError(54, 'peer reset')

        def call(self, route):
            assert route == '/window/size'
            requests.append(clock[0])
            if len(requests) <= failures:
                advance(4)
                raise socket.timeout('slow window size')
            return {'width': 320, 'height': 568}

    with patch.object(wda.subprocess, 'Popen', return_value=proxy), \
            patch.object(wda, 'owns_listener', side_effect=owns), \
            patch.object(wda.time, 'sleep', side_effect=advance), \
            patch.object(wda.time, 'monotonic', side_effect=lambda: clock[0]):
        try:
            with wda.usb_wda(Client, 'offline', 'fixture', 320, 568,
                             runner='fixture.runner', bootstrap=bootstrap):
                result = {'status': 'PASS'}
        except wda.ReadbackError as error:
            result = wda.readback_failure(error, 'tap-readback')
    proxy.terminate.assert_called_once()
    proxy.wait.assert_called_once()
    return result, probes, requests, clock[0]


# Nearly all of listener startup's budget is used. Two four-second HTTP
# timeouts must still leave time for a third successful calibration request.
result, probes, requests, elapsed = scenario(listener_after=11, failures=2)
assert result['status'] == 'PASS', result
assert len(probes) == 12 and len(requests) == 3
assert requests[0] > 2 and requests[-1] - requests[0] > 8
assert elapsed > 10

result, probes, requests, elapsed = scenario(listener_after=12)
assert result['reason'] == 'WDA USB endpoint unavailable', result
assert not requests and len(probes) == 12

result, probes, requests, elapsed = scenario(failures=100)
assert result['reasonCode'] == 'WDA_CALIBRATION_TIMEOUT', result
assert result['reason'] == 'WDA display calibration timed out'
assert result['stage'] == 'tap-readback'
assert result['lastReadback']['stage'] == 'display-calibration'
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_TIMEOUT'
assert len(probes) == 1 and len(requests) == 3 and 12 <= elapsed < 13

result, probes, requests, elapsed = scenario(verify_fails=True)
assert result['reasonCode'] == 'WDA_RUNNER_STATUS_TIMEOUT', result
assert result['lastReadback']['stage'] == 'runner-status'
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_UNREACHABLE'
assert result['lastReadback']['osErrno'] == 54
assert not requests and 12 <= elapsed < 13

result, probes, requests, elapsed = scenario(bootstrap=True)
assert result['status'] == 'PASS' and not requests
print('offline WDA acquisition and calibration budgets passed')
