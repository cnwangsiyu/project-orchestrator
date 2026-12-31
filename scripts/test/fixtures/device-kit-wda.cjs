const fs = require('node:fs');
const http = require('node:http');

module.exports = ({ port, bundle, s }) => {
  if (s.wdaSeparateListener) {
    const listener = require('node:child_process').spawn(process.execPath, ['-e', [
      'process.once("disconnect", () => process.exit(0));',
      'require("node:net").createServer(socket => socket.destroy()).listen(+process.argv[1], "127.0.0.1");',
    ].join('\n'), String(port)], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    process.once('SIGTERM', () => listener.kill('SIGTERM'));
    return;
  }
  const sessionId = 'FWDA';
  const element = (id) => ({ 'element-6066-11e4-a52e-4f735466cecf': id });
  const fixtureState = process.env.FIXTURE_STATE;
  const update = fields => {
    const next = fixtureState + '.' + process.pid;
    fs.writeFileSync(next, JSON.stringify({ ...JSON.parse(fs.readFileSync(fixtureState, 'utf8')), ...fields }));
    fs.renameSync(next, fixtureState);
  };
  const escape = text => text.replace(/[<&"]/g, character => ({ '<': '&lt;', '&': '&amp;', '"': '&quot;' })[character]);
  let sample = 0, guard = 0, rotations = 0, clicked = false, preciseSwitch = false;
  const defaultIdleSettings = { waitForIdleTimeout: 10, animationCoolOffTimeout: 2 };
  http.createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : undefined;
    const route = request.url.startsWith('/session/FWDA') ? request.url.slice('/session/FWDA'.length) : request.url;
    fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({
      tool: 'wda', args: [request.method, route], body, at: Date.now(),
    }) + '\n');
    let value = null;
    const state = JSON.parse(fs.readFileSync(fixtureState, 'utf8'));
    const idleSettings = state.wdaIdleSettings ?? defaultIdleSettings;
    const busy = state.wdaNeverIdle && state.iosPID > 0;
    if (busy && (request.method !== 'POST' || route !== '/wda/tap' || !state.wdaIdleFreeCapabilities ||
        Object.keys(defaultIdleSettings).some(key => idleSettings[key] !== 0))) return;
    const scene = state.wdaSystemAlerts?.[0];
    if (state.wdaAppReadMs) {
      // WDA serves one request at a time. Reading a busy app's tree goes on after
      // the client leaves, and every later request waits behind it, even /status
      // through a new USB forward. Without a system alert, /alert/text reads the app.
      const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
      const busyFor = () => (JSON.parse(fs.readFileSync(fixtureState, 'utf8')).wdaBusyUntil ?? 0) - Date.now();
      while (busyFor() > 0) await pause(Math.min(busyFor(), 50));
      if (['/source', '/window/size', '/elements'].includes(route) || route === '/alert/text' && !scene
        && !state.wdaSpringboardSamples && !state.wdaSpringboardLag && state.wdaForeground !== 'com.apple.springboard') {
        update({ wdaBusyUntil: Date.now() + state.wdaAppReadMs });
        await pause(state.wdaAppReadMs);
      }
    }
    if (route === '/source' && state.wdaSourceResets > 0) {
      update({ wdaSourceResets: state.wdaSourceResets - 1 });
      return response.destroy();
    }
    if (route === '/source' && state.wdaSourceHang) return;
    if (state.iosPID > 0 && state.wdaForegroundHangRoutes?.includes(route)
      && (route !== '/appium/settings' || request.method === 'GET')) return;
    if (state.wdaNamedAlertClicked && state.wdaPostNamedAlert === null && state.wdaClearanceRetryDelay?.[route]) {
      await new Promise(resolve => setTimeout(resolve, state.wdaClearanceRetryDelay[route]));
    }
    if (state.wdaBusyReadback && state.iosPID > 0 && !scene && (
      ['/wda/apps/list', '/wda/activeAppInfo', '/wda/locked', '/source', '/window/size', '/elements'].includes(route)
      || route === '/alert/text' && state.wdaBusyReadback === 'alert-timeout')) return;
    const message = scene?.message ?? 'Fixture purpose';
    const alertTag = scene?.sheet ? 'XCUIElementTypeSheet' : 'XCUIElementTypeAlert';
    const appPid = s.wdaForegroundPid ?? (s.wdaDvt ? state.legacyPID : s.iosPID);
    const defaultApp = state.wdaScopedDefault ?? s.wdaDefault ?? (state.wdaConfigured ? 'auto' : bundle);
    const selectedOwned = defaultApp === bundle && state.wdaAppState === 4;
    const springboard = { bundleId: 'com.apple.springboard', pid: 150 };
    if (route === state.wdaNonJsonRoute || route === '/alert/text' && state.wdaNonJsonAlert) {
      return response.writeHead(500, { 'Content-Type': 'text/plain' }).end('fixture WDA error');
    }
    // The startup suite's Python fixture consumes these delays against the
    // actual HTTP timeout. Still record each request and apply its state changes.
    const latency = ms => response.setHeader('X-Fixture-WDA-Latency-Ms', ms);
    const hang = () => { latency('hang'); response.end(); };
    if (state.wdaUnhealthy) {
      if (route === '/status' && state.wdaLookupHangAfterStatus) update({ iosLookupHang: state.wdaBundle });
      if (route === '/status' && state.wdaRecoveryFails) latency(2250);
      return response.writeHead(503).end('{}');
    }
    if (route === '/status') {
      // In the never-idle fixture the proxy can listen before XCTest finishes
      // initializing. Don't let a session write race the runner's startup state.
      if ((state.wdaNeverIdle || state.wdaRequireLiveRunner) && !state.wdaRunnerPid) return response.writeHead(503).end('{}');
      if (state.wdaResetStatus) return response.destroy();
      if (state.wdaStatusHang) return hang();
      if (state.wdaStatusHangs > 0) {
        update({ wdaStatusHangs: state.wdaStatusHangs - 1,
          ...(state.wdaStatusHangs === 1 && state.wdaLoseRunnerOnTimeout && { wdaRunnerPid: 0 }) });
        return hang();
      }
      if (state.wdaStatusDelayMs) latency(state.wdaStatusDelayMs);
      if (s.wdaDvt && !state.wdaBootMarker && !state.wdaRunnerPid) return response.destroy();
      if (s.wdaDvt && state.wdaBootMarker) {
        value = { ready: true, build: { productBundleIdentifier: s.wdaForeignEndpoint ? 'org.example.foreign' : state.wdaBootMarker },
          os: { version: s.wdaOs ?? '16.7.10' } };
        return response.end(JSON.stringify({ value, sessionId: s.wdaOccupied ? 'EXISTING' : state.wdaCreated ? sessionId : null }));
      }
      if ((state.wdaXCTestUnavailable || state.wdaRequireUserspace || state.wdaStartDiagnostic) && !state.wdaRunnerPid) return response.writeHead(503).end('{}');
      value = { build: s.wdaStatusBuild === undefined ? { productBundleIdentifier: s.wdaBundle } : s.wdaStatusBuild };
      return response.end(JSON.stringify({ value, sessionId: state.wdaCreated || state.wdaStaleSession ? sessionId : null }));
    } else if (route === '/session' && request.method === 'POST') {
      if (state.wdaSessionRejected) return response.writeHead(500).end(JSON.stringify({ value: { error: 'session not created' } }));
      const caps = body.capabilities.alwaysMatch;
      const wdaIdleFreeCapabilities = caps.shouldWaitForQuiescence === false && caps.waitForIdleTimeout === 0;
      update({ wdaCreated: true, wdaStaleSession: false, wdaIdleFreeCapabilities,
        wdaIdleSettings: { ...defaultIdleSettings, ...(wdaIdleFreeCapabilities && { waitForIdleTimeout: 0 }) } });
      value = { sessionId: s.wdaBadStartSession ? 'invalid/session' : sessionId };
    } else if (route === '/wda/tapRaw') {
      if (!state.wdaRawTapV1 || request.url !== '/session/FWDA/wda/tapRaw') {
        response.statusCode = 404;
        value = { error: 'unknown command' };
      } else if (request.method === 'GET') {
        if (state.wdaRawTapPreflightHang) return hang();
        if (state.wdaRawTapPreflightJson !== undefined) {
          return response.end(`{"value":${state.wdaRawTapPreflightJson},"sessionId":${JSON.stringify(sessionId)}}`);
        }
        value = { protocol: 1, width: 414, height: 896 };
      } else {
        if (state.wdaCoordinateRequiresNoIdle && (!state.wdaIdleFreeCapabilities
          || Object.keys(defaultIdleSettings).some(key => idleSettings[key] !== 0))) return hang();
        if (state.wdaPreparedTapCapturePid !== undefined) update({ dvtPidAfterCapture: state.wdaPreparedTapCapturePid });
        if (state.wdaPreparedTapTimeout) return hang();
        value = state.wdaRawTapReceipt ?? { outcome: 'ACKNOWLEDGED', setupMs: 2, synthesizeMs: 3, ackMs: 61 };
      }
    } else if (route === '/wda/tap/0') {
      response.statusCode = 404;
      value = { error: 'unknown command' };
    } else if (route === '/wda/tap' || route === '/element/field/value') {
      if (route === '/wda/tap') {
        if (state.wdaPointReset) return response.destroy();
        if (state.iosPID > 0 && state.wdaCoordinateRequiresNoIdle && (!state.wdaIdleFreeCapabilities
          || Object.keys(defaultIdleSettings).some(key => idleSettings[key] !== 0))) return hang();
        if (state.wdaPreparedTapTimeout) {
          if (state.wdaPreparedTapCapturePid !== undefined) update({ dvtPidAfterCapture: state.wdaPreparedTapCapturePid });
          return hang();
        }
      }
      value = null;
    } else if (route === '/element/active') value = element(state.interactionField ? 'approved-control' : 'field');
    else if (route === '/element/field/attribute/type') value = s.wdaFieldType ?? 'XCUIElementTypeTextField';
    else if (route === '/element/field/attribute/name' || route === '/element/field/attribute/label') value = s.wdaFieldLabel ?? 'Fixture input';
    else if (route === '/wda/alert/buttons') { if (s.wdaNoButtonsEndpoint) response.statusCode = 404; else value = scene?.reportedButtons ?? scene?.buttons ?? [];
    } else if (route === '/rotation') {
      rotations++;
      value = state.wdaRotation ?? { x: 0, y: 0, z: rotations >= (state.wdaRotateAt ?? Infinity) ? 180 : 0 };
    } else if (route === '/window/size') {
      if (state.wdaCalibrationHang) return hang();
      if (state.wdaCalibrationResets > 0) {
        update({ wdaCalibrationResets: state.wdaCalibrationResets - 1,
          ...(state.wdaCalibrationResets === 1 && { wdaRunnerPid: 0 }) });
        return response.destroy();
      }
      value = { width: s.wdaWidth ?? (s.wdaDvt ? 375 : 414), height: s.wdaHeight ?? (s.wdaDvt ? 667 : 896) };
    } else if (route === '/appium/settings' && state.wdaStaleSession) {
      response.statusCode = 404; value = { error: 'invalid session id' };
    } else if (route === '/appium/settings') {
      if (request.method === 'POST') {
        const desired = body.settings;
        update({ wdaConfigured: true,
          ...(Object.hasOwn(desired, 'respectSystemAlerts') && !state.wdaIgnoreRespectSystemAlerts && { wdaRespectSystemAlerts: desired.respectSystemAlerts }),
          ...(state.wdaAppState !== undefined && desired.defaultActiveApplication && {
          wdaScopedDefault: desired.defaultActiveApplication,
        }), ...(!state.wdaIgnoreIdleSettings && Object.hasOwn(desired, 'waitForIdleTimeout') && {
          wdaIdleSettings: { ...idleSettings, waitForIdleTimeout: desired.waitForIdleTimeout, animationCoolOffTimeout: desired.animationCoolOffTimeout },
        }) });
      }
      value = {
        ...(state.wdaMissingIdleSettings ? {} : idleSettings),
        defaultActiveApplication: defaultApp,
        autoClickAlertSelector: s.wdaAutoSelector ?? '',
        defaultAlertAction: s.wdaDefaultAlert ?? '',
        ...(state.wdaRespectSystemAlerts !== undefined && { respectSystemAlerts: state.wdaRespectSystemAlerts }),
      };
    } else if (route === '/wda/apps/list') {
      guard++;
      const foreground = state.wdaForeground ?? (guard >= (s.wdaSwitchAt ?? Infinity) ? 'com.apple.springboard' : bundle);
      value = [{ bundleId: foreground, pid: appPid }];
      if (state.wdaSpringboardSamples > 0) {
        update({ wdaSpringboardSamples: state.wdaSpringboardSamples - 1 });
        value = [springboard];
      }
      if (scene && !scene.appOwned) value = scene.activeApps ?? (s.wdaDvt && !scene.appAlsoForeground ? [springboard] : [springboard, ...value]);
      // SpringBoard stays listed after its prompt closed, until a stalled alert read.
      if (state.wdaSpringboardLag && state.wdaNamedAlertClicked) value = [springboard];
      if (s.wdaAmbiguousForeground) value.push({ bundleId: 'com.example.overlay', pid: 999 });
      if (s.wdaBackgroundApps) value.unshift(...s.wdaBackgroundApps);
    } else if (route === '/wda/apps/state' && body?.bundleId === bundle) value = state.wdaAppState;
    else if (route === '/wda/activeAppInfo' && selectedOwned) value = { bundleId: bundle, pid: state.wdaSelectedPid ?? state.iosPID };
    else if (route === '/wda/activeAppInfo' && s.wdaActiveAppInfo !== undefined) value = s.wdaActiveAppInfo;
    else if (route === '/wda/activeAppInfo' && s.wdaDvt) value = s.wdaSelectedApp ?? { bundleId: bundle, pid: appPid };
    else if (route === '/wda/locked') value = s.wdaLocked ?? false;
    else if (route === '/alert/text') {
      if (state.wdaNamedAlertClicked && state.wdaPostNamedAlert === 'timeout-once') {
        update({ wdaPostNamedAlert: null, wdaSpringboardLag: false });
        return;
      }
      if (state.wdaNamedAlertClicked && state.wdaPostNamedAlert === 'timeout') return;
      if (state.wdaNamedAlertClicked && state.wdaPostNamedAlert === 'error') return response.destroy();
      if (scene && (!scene.sourceOnly || selectedOwned && scene.scopedAlert)) value = [scene.title, message].filter(Boolean).join('\n');
      else if (s.wdaAlert && guard >= (s.wdaAlertAt ?? 1)) value = s.wdaAlert;
      else {
        response.statusCode = 404;
        value = { error: s.wdaAlertUnknown ? 'unknown command' : 'no such alert' };
      }
    } else if (route === '/alert/accept' && scene && request.method === 'POST') {
      if (!scene.buttons.includes(body?.name)) { response.statusCode = 400; value = { error: 'invalid argument' }; }
      else if (!scene.sticky) update({ wdaSystemAlerts: state.wdaSystemAlerts.slice(1), wdaNamedAlertClicked: true, ...state.wdaAfterNamedAlert });
    } else if (state.interactionXml && !scene && route === '/source') value = state.interactionXml;
    else if (state.interactionXml && route === '/actions') {
      if (state.afterSwipeXml) update({ interactionXml: state.afterSwipeXml });
    } else if (route === '/wda/homescreen' && request.method === 'POST') {
      if (!state.wdaHomeIgnored) update({ wdaForeground: 'com.apple.springboard' });
    } else if (route === '/wda/pressButton') { /* No effect, as on the iPhone 11. */ }
    else if (state.interactionXml && route === '/wda/keys') value = null;
    else if (state.interactionXml && route === '/element/approved-control/click') update({ interactionField: true });
    else if (state.interactionXml && /^\/element\/approved-control\/(value|clear)$/.test(route)) value = null;
    else if (state.interactionXml && route === '/element/approved-control/attribute/type') value = 'XCUIElementTypeTextField';
    else if (route === '/source' && state.wdaAppState !== undefined && !selectedOwned) {
      response.statusCode = 500;
    } else if (route === '/source' && scene) {
      const sourceMessage = scene.sourceMessage ?? message;
      const sourceApp = scene.sourceApp ?? (scene.appOwned || (s.wdaDvt && scene.appAlsoForeground && defaultApp !== 'auto') ? 'Device Fixture' : 'SpringBoard');
      value = '<AppiumAUT><XCUIElementTypeApplication name="' + escape(sourceApp) +
        '"><' + alertTag + ' visible="true"><XCUIElementTypeStaticText visible="true" label="' +
        escape(scene.title) + '"/>' + (sourceMessage ? '<XCUIElementTypeStaticText visible="true" label="' +
        escape(sourceMessage) + '"/>' : '') + scene.buttons.map(label =>
        '<XCUIElementTypeButton visible="true" enabled="true" label="' + escape(label) + '"/>').join('') +
        (scene.precise !== undefined ? `<XCUIElementTypeSwitch visible="true" enabled="true" label="Precise Location" value="${scene.precise ? 1 : 0}"/>` : '') +
        (scene.secure ? '<XCUIElementTypeSecureTextField visible="true"/>' : '') +
        '</' + alertTag + '></XCUIElementTypeApplication></AppiumAUT>';
    } else if (route === '/source') value = '<AppiumAUT><XCUIElementTypeApplication name="Device Fixture"/></AppiumAUT>';
    else if (route === '/screenshot' && scene) value = 'iVBORw0KGgo=';
    else if (route === '/screenshot' && (s.wdaObservation || state.interactionXml)) value = s.wdaBadImage ? 'not png' :
      Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080200000000000000' + (s.wdaBlack ? '00' : 'ff'), 'hex').toString('base64');
    else if (route === '/screenshot') value = 'iVBORw0KGgo=';
    else if (route === '/elements' && request.method === 'POST' && body.using === 'xpath' && scene) {
      require('node:assert/strict').ok(body.value.startsWith(`//XCUIElementTypeApplication[@name='${scene.sourceApp ?? 'SpringBoard'}']//${alertTag}`));
      preciseSwitch = body.value.includes('//XCUIElementTypeSwitch');
      value = [element('system-alert-' + (state.wdaSystemAlertIndex ?? 0))];
    } else if (route.startsWith('/element/system-alert-') && scene) {
      const target = '/element/system-alert-' + (state.wdaSystemAlertIndex ?? 0);
      if (route === target + '/attribute/hittable') value = true;
      else if (route === target + '/click' && request.method === 'POST') {
        if (preciseSwitch) update({ wdaSystemAlerts: [{ ...scene, precise: true }, ...state.wdaSystemAlerts.slice(1)] });
        else if (!scene.sticky) update({ wdaSystemAlerts: state.wdaSystemAlerts.slice(1), wdaSystemAlertIndex: (state.wdaSystemAlertIndex ?? 0) + 1 });
      } else response.statusCode = 404;
    } else if (route === '/wda/res/springboard-alert-v1' && request.method === 'GET') {
      if (!state.wdaSpringboardAlertV1) {
        return response.writeHead(404).end(JSON.stringify({ value: { error: 'unknown command' }, sessionId: null }));
      }
      if (state.wdaSpringboardPredicateHang) return hang();
      if (state.wdaPidChangeAtAlertPredicate || state.wdaIdleDriftAtAlertPredicate) {
        const count = (state.wdaAlertPredicateCount ?? 0) + 1;
        update({ wdaAlertPredicateCount: count, ...(count === state.wdaPidChangeAtAlertPredicate && { iosPID: appPid + 10 }),
          ...(count === state.wdaIdleDriftAtAlertPredicate && { wdaIdleSettings: { ...idleSettings, animationCoolOffTimeout: '0' } }) });
      }
      value = { ...springboard, present: !!scene && !scene.appOwned, ...state.wdaSpringboardProofOverride };
    } else if (route === '/elements' && request.method === 'POST' && body.using === 'predicate string'
      && body.value === "type == 'XCUIElementTypeAlert' OR type == 'XCUIElementTypeSheet'") {
      value = scene && (scene.appOwned || state.wdaRespectSystemAlerts) ? [element('fixture-alert')] : [];
    } else if (route === '/elements' && request.method === 'POST' && body.using === 'class name'
      && body.value === 'XCUIElementTypeApplication') value = s.wdaMissingRoot ? [] : [element('approved-root')];
    else if (route === '/element/approved-root/elements' && request.method === 'POST' && body.using === 'predicate string') {
      sample++;
      assertExact(body.value);
      value = Array.from({ length: s.wdaMatches ?? 1 }, (_, index) =>
        element(index === 0 ? sample === 2 && s.wdaNewHandle ? 'changed-control' : 'approved-control' : 'other-control'));
    } else if (/^\/element\/(?:approved|changed)-control\//.test(route)) {
      if (route.endsWith('/attribute/name')) value = s.wdaName ?? 'fixture.record';
      else if (route.endsWith('/attribute/label')) value = s.wdaLabel ?? 'Start Recording';
      else if (route.endsWith('/attribute/hittable')) value = s.wdaHittable ?? true;
      else if (route.endsWith('/rect')) value = { x: s.wdaX ?? 20, y: sample === 2 && s.wdaMoved ? 80 : 75, width: 100, height: 40 };
      else if (route.endsWith('/click') && request.method === 'POST' && !clicked && sample === 2) {
        clicked = true;
        if (state.wdaAfterTap) update({ wdaSystemAlerts: state.wdaAfterTap, wdaAfterTap: null });
        if (s.wdaClickFailed) response.statusCode = 500;
      } else response.statusCode = 400;
    } else response.statusCode = 404;
    response.end(JSON.stringify({ value, sessionId: s.wdaWrongSession || busy && state.wdaWrongSessionAfterLaunch ? 'OTHER' : sessionId }));
  }).listen(port, '127.0.0.1');
};

function assertExact(expr) {
  require('node:assert/strict').match(expr,
    /^(?:name|label) == ("(?:[^"\\]|\\.)*") AND visible == true AND enabled == true AND type != 'XCUIElementTypeApplication'$/);
  JSON.parse(expr.match(/^(?:name|label) == ("(?:[^"\\]|\\.)*") /)[1]);
}
