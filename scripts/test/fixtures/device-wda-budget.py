"""Offline retry-budget regression: no USB, HTTP server or real sleeping."""
import importlib.util
from pathlib import Path
from unittest.mock import Mock, patch
import socket

spec = importlib.util.spec_from_file_location('wda', Path(__file__).parents[2] / 'res/device-wda.py')
wda = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wda)


def scenario(listener_after=0, resets=0, reply_after=0, bootstrap=False, verify_fails=False):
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
        def verify_runner(self, bundle, *, timeout):
            assert bundle == 'fixture.runner' and timeout == 4
            if verify_fails:
                advance(4)
                raise ConnectionResetError(54, 'peer reset')

            advance(0.009)

        def request(self, route, *, bound, max_bytes, timeout):
            assert route == '/session/fixture/window/size'
            requests.append((clock[0], timeout))
            if len(requests) <= resets:
                raise ConnectionResetError(54, 'peer reset')
            advance(min(reply_after, timeout))
            if reply_after > timeout:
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


# A quick runner identity can be followed by slow app-backed geometry.
# Listener startup does not consume geometry's independent 12s budget.
result, probes, requests, elapsed = scenario(listener_after=11, reply_after=9)
assert result['status'] == 'PASS', result
assert len(probes) == 12 and len(requests) == 1
assert requests[0][0] > 2 and requests[0][1] == 12 and elapsed > 11

result, probes, requests, elapsed = scenario(resets=2, reply_after=9)
assert result['status'] == 'PASS', result
assert [round(timeout, 2) for _, timeout in requests] == [12, 11.75, 11.5]
assert elapsed < 10

result, probes, requests, elapsed = scenario(resets=3)
assert result['reasonCode'] == 'WDA_CALIBRATION_UNREACHABLE', result
assert result['stage'] == 'display-calibration'
assert result['lastReadback']['osErrno'] == 54
assert len(requests) == 3 and elapsed < 1

result, probes, requests, elapsed = scenario(listener_after=12)
assert result['reason'] == 'WDA USB endpoint unavailable', result
assert not requests and len(probes) == 12

result, probes, requests, elapsed = scenario(reply_after=100)
assert result['reasonCode'] == 'WDA_CALIBRATION_TIMEOUT', result
assert result['reason'] == 'WDA display calibration timed out'
assert result['stage'] == 'display-calibration'
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_TIMEOUT'
assert result['lastReadback']['calibrationAttemptsMs'] == [12000]
assert len(probes) == 1 and len(requests) == 1 and 12 <= elapsed < 12.1

result, probes, requests, elapsed = scenario(verify_fails=True)
assert result['reasonCode'] == 'WDA_RUNNER_STATUS_UNREACHABLE', result
assert result['lastReadback']['stage'] == 'runner-status'
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_UNREACHABLE'
assert result['lastReadback']['osErrno'] == 54
assert not requests and 12 <= elapsed < 13

result, probes, requests, elapsed = scenario(bootstrap=True)
assert result['status'] == 'PASS' and not requests


def status_probe(replies):
    clock, budgets = [0.0], []
    proxy = Mock()
    proxy.poll.return_value = None
    client = wda.BoundWda(proxy, 0, 'fixture', 320, 568)
    replies = iter(replies)

    def advance(seconds):
        clock[0] += seconds

    def verify(bundle, *, timeout):
        assert bundle == 'fixture.runner'
        budgets.append(timeout)
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        advance(min(reply, timeout))
        if reply > timeout:
            raise socket.timeout('slow status')
        return {'value': {'build': {'bundleId': bundle}}}

    with patch.object(wda.time, 'sleep', side_effect=advance), \
            patch.object(wda.time, 'monotonic', side_effect=lambda: clock[0]), \
            patch.object(client, 'verify_runner', side_effect=verify):
        try:
            wda.wait_runner_status(client, 'fixture.runner')
            result = {'status': 'PASS'}
        except wda.ReadbackError as error:
            result = wda.readback_failure(error, 'bound-readback')
    return result, budgets, clock[0], client.readiness


result, budgets, elapsed, readiness = status_probe([6, 9])
assert result['status'] == 'PASS', result
assert budgets == [4, 15.75], budgets
assert readiness['runnerStatusMs'] == [4000, 9000] and elapsed == 13.25

result, budgets, elapsed, readiness = status_probe([60, 60])
assert result['reasonCode'] == 'WDA_RUNNER_STATUS_TIMEOUT', result
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_TIMEOUT'
assert len(budgets) == 2 and elapsed == 20

result, budgets, elapsed, readiness = status_probe([ConnectionResetError()] * 3)
assert result['reasonCode'] == 'WDA_RUNNER_STATUS_UNREACHABLE', result
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_UNREACHABLE'
assert len(budgets) == 3 and elapsed <= 1

result, budgets, elapsed, readiness = status_probe([6, ConnectionResetError(), ConnectionResetError()])
assert result['reasonCode'] == 'WDA_RUNNER_STATUS_TIMEOUT', result
assert result['lastReadback']['reasonCode'] == 'ENDPOINT_UNREACHABLE'

result, budgets, elapsed, readiness = status_probe([6, wda.RunnerMismatch('foreign runner')])
assert result['reasonCode'] == 'RUNNER_IDENTITY_MISMATCH', result
assert len(budgets) == 2

# Multiple XCTest-active apps are only disambiguated for launch, and only
# by the automatic selector corroborated against the launched bundle and PID.
target = {'bundleId': 'com.example.test', 'pid': 200}
foreign = {'bundleId': 'com.apple.Preferences', 'pid': 444}
request = dict(bundle=target['bundleId'], pid=target['pid'], name='Test', verifyForeground=True)


def clear_launch(apps, active, *, default='auto', locked=False, scoped=False):
    client = wda.SystemAlert(None, 0, 'fixture', 414, 896)
    values = {'/appium/settings': dict(defaultActiveApplication=default, autoClickAlertSelector='', defaultAlertAction=''),
              '/alert/text': wda.no_alert, '/wda/apps/list': apps, '/wda/locked': locked, '/wda/activeAppInfo': active,
              '/source': '<XCUIElementTypeApplication name="Settings"/>'}

    def call(route, **kwargs):
        if isinstance(values[route], Exception):
            raise values[route]
        return values[route]

    client.call = Mock(side_effect=call)

    def source_request(route, *, bound, timeout):
        # Bounded source reads use the transport directly. Keep this fixture
        # offline while exercising read_source's session and timeout contract.
        assert route == '/session/fixture/source' and bound is True
        assert 0 < timeout <= 4
        return client.call('/source')

    client.request = Mock(side_effect=source_request)
    try:
        result = client.sample_alert(dict(request, borrowedPermission=scoped, mixedPermissionTree=scoped))
    except wda.TapRefused as error:
        result = error.result
    return result, [call.args[0] for call in client.call.call_args_list]


result, routes = clear_launch([foreign, target], target)
assert result['status'] == 'CLEAR' and result['foregroundReadback']['activeAppInfo'] == target
assert result['foregroundReadback']['source'] == 'wda-active-app-info'
result, routes = clear_launch([foreign, target], foreign)
assert result['status'] == 'FOREGROUND_MISMATCH' and result['foregroundReadback']['frontmost']['bundle'] == foreign['bundleId']
for apps, active, options, selector_called in [
    ([foreign, target], {**target, 'pid': 888}, {}, True),
    ([foreign, target], {'bundleId': target['bundleId']}, {}, True),
    ([foreign, target], wda.ReadbackError('unsupported', 'WDA_HTTP_404'), {}, True),
    ([foreign, target], target, {'default': target['bundleId']}, False),
    ([foreign, target], target, {'locked': True}, False),
    ([foreign, {**target, 'pid': 888}], target, {}, False),
    ([foreign, target, {**target, 'pid': 888}], target, {}, False),
    ([{**foreign, 'pid': target['pid']}, target], target, {}, False),
    ([foreign, target, None], target, {}, False),
]:
    result, routes = clear_launch(apps, active, **options)
    assert result['status'] == 'FOREGROUND_MISMATCH', result
    assert routes.count('/wda/activeAppInfo') == int(selector_called), routes
    assert '/source' not in routes, routes

# The scoped alert scan already has a source snapshot. Include its root on
# mismatch, without refreshing the selector or the tree to build the receipt.
result, routes = clear_launch([foreign, target], foreign, scoped=True)
assert result['status'] == 'FOREGROUND_MISMATCH', result
assert result['foregroundReadback']['activeAppInfo'] == foreign
assert result['foregroundReadback']['sourceRoots'] == ['Settings']
assert routes.count('/wda/activeAppInfo') == routes.count('/source') == 1, routes

# An observation mismatch on a locked device must not inspect its lock screen.
client = wda.TestTap(None, 0, 'fixture', 414, 896)
client.call = Mock()
result = client.mismatch_evidence(target['bundleId'], [foreign], True)
assert result['foregroundReadback']['frontmost']['bundle'] == foreign['bundleId']
assert 'sourceRoots' not in result['foregroundReadback']
client.call.assert_not_called()

print('offline WDA acquisition, calibration and launch evidence passed')
