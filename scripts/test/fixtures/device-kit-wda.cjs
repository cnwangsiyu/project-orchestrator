const fs = require('node:fs');
const http = require('node:http');

module.exports = ({ port, bundle, s }) => {
  const sessionId = 'FWDA';
  const element = (id) => ({ 'element-6066-11e4-a52e-4f735466cecf': id });
  let sample = 0, guard = 0, clicked = false;
  http.createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    const body = data ? JSON.parse(data) : undefined;
    const route = request.url.startsWith('/session/FWDA') ? request.url.slice('/session/FWDA'.length) : '';
    fs.appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify({
      tool: 'wda', args: [request.method, route], body, at: Date.now(),
    }) + '\n');
    let value = null;
    if (route === '/window/size') value = { width: s.wdaWidth ?? 414, height: 896 };
    else if (route === '/appium/settings') value = {
      defaultActiveApplication: s.wdaDefault ?? bundle,
      autoClickAlertSelector: s.wdaAutoSelector ?? '',
      defaultAlertAction: s.wdaDefaultAlert ?? '',
    };
    else if (route === '/wda/apps/list') {
      guard++;
      const foreground = s.wdaForeground ?? (guard >= (s.wdaSwitchAt ?? Infinity) ? 'com.apple.springboard' : bundle);
      value = [{ bundleId: foreground, pid: s.wdaForegroundPid ?? s.iosPID }];
      if (s.wdaAmbiguousForeground) value.push({ bundleId: 'com.example.overlay', pid: 999 });
    } else if (route === '/wda/locked') value = s.wdaLocked ?? false;
    else if (route === '/alert/text') {
      if (s.wdaAlert && guard >= (s.wdaAlertAt ?? 1)) value = s.wdaAlert;
      else {
        response.statusCode = 404;
        value = { error: s.wdaAlertUnknown ? 'unknown command' : 'no such alert' };
      }
    } else if (route === '/elements' && request.method === 'POST' && body.using === 'class name'
      && body.value === 'XCUIElementTypeApplication') value = s.wdaMissingRoot ? [] : [element('approved-root')];
    else if (route === '/element/approved-root/elements' && request.method === 'POST' && body.using === 'xpath') {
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
        if (s.wdaClickFailed) response.statusCode = 500;
      } else response.statusCode = 400;
    } else response.statusCode = 404;
    response.end(JSON.stringify({ value, sessionId: s.wdaWrongSession ? 'OTHER' : sessionId }));
  }).listen(port, '127.0.0.1');
};

function assertExact(expr) {
  require('node:assert/strict').match(expr,
    /^\.\/\/\*\[@(?:name|label) = .+ and @visible = 'true' and @enabled = 'true' and not\(self::XCUIElementTypeApplication\)\]$/);
}
