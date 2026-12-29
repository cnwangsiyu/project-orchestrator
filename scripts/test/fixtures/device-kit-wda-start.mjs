import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withDeviceFixture } from './device-kit.mjs';

// Shared by the device-kit-wda-{start,recovery,raw-tap,prepared,prepared-guards}
// suites. Every fixture has its own state, so the suites can run side by side.
// Add a new case to a short suite: in one serial suite these cases took 710 s
// alone and reached the 960 s limit on a busy host.
export function withWdaFixture(run, options) {
  withDeviceFixture(fixture => {
    fixture.env.PYTHONPATH = fileURLToPath(new URL('./wda-start-clock/', import.meta.url));
    fixture.env.PYTHONDONTWRITEBYTECODE = '1';
    run(fixture);
  }, options);
}

export function withPreparedWdaFixture(run, options, runner = 'com.example.T44WDA.xctrunner') {
  withWdaFixture(fixture => {
    const { dir, env } = fixture;
    const pmdPackage = path.join(dir, 'pmd');
    const pmdModule = fileURLToPath(new URL('./wda-prepared-xctest.py', import.meta.url));
    const stub = fs.readFileSync(pmdModule, 'utf8');
    const expectedBundle = "bundle = 'com.example.T44WDA.xctrunner'";
    assert.ok(stub.includes(expectedBundle));
    for (const module of ['remote/userspace_tunnel.py', 'services/dvt/testmanaged/xcuitest.py']) {
      const file = path.join(pmdPackage, 'pymobiledevice3', module);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // Keep the stub's runner-identity assertion independent of the kit request.
      fs.writeFileSync(file, stub.replace(expectedBundle, `bundle = ${JSON.stringify(runner)}`));
    }
    env.PYTHONPATH += path.delimiter + pmdPackage;
    env.FIXTURE_PMD_DISPATCH = path.join(dir, 'pymobiledevice3');
    const pmd = path.join(dir, 'bin/pymobiledevice3');
    fs.symlinkSync(path.join(dir, 'bin/fixture'), env.FIXTURE_PMD_DISPATCH);
    fs.unlinkSync(pmd);
    fs.writeFileSync(pmd, '#!/usr/bin/env python3\nimport os, sys\ntool = os.environ["FIXTURE_PMD_DISPATCH"]\nos.execv(tool, [tool, *sys.argv[1:]])\n', { mode: 0o700 });
    run(fixture);
  }, options);
}

// A prepared shared runner and a Profile tap plan for the lynx-view app. The
// caller still runs wda-prepare and launches the app.
export function withPreparedProfileFixture(run) {
  withPreparedWdaFixture(fixture => {
    const { lease, register, update, blocked, registryPath, bundle, dir } = fixture;
    const id = 'iphone11', runner = 'com.example.T44WDA.xctrunner', version = '48.1.0/481000';
    lease(id); register(id, 'lynx-view', version);
    const registry = JSON.parse(fs.readFileSync(registryPath));
    const row = { project: 'webview-followup', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
    registry.devices[id][runner] = row;
    fs.writeFileSync(registryPath, JSON.stringify(registry));

    const snapshotRoutes = ['/wda/apps/list', '/wda/activeAppInfo', '/alert/text', '/elements', '/source', '/window/size', '/rotation'];
    const frame = { anchors: [
      { label: 'home', x: 0.10, y: 0.93, width: 0.07, height: 0.01, luma: { ink: 246, background: 0 } },
      { label: 'profile', x: 0.90, y: 0.93, width: 0.08, height: 0.01, luma: { ink: 231, background: 0 } },
    ] };
    frame.rows = frame.anchors.map(({ label, x, y, height }) => ({ text: label, x, y, height }));
    update({ coreVersion: version, coreAppsHangWithApp: true, wdaLookupHangWithApp: true, wdaBundle: runner,
      wdaTap: true, wdaRequireLiveRunner: true, wdaAppState: 4, wdaForegroundHangRoutes: snapshotRoutes,
      wdaSpringboardAlertV1: true, wdaRawTapV1: true, wdaCoordinateRequiresNoIdle: true, profileClearanceFrame: frame });
    const prepare = ['wda-prepare', id, '--bundle', bundle, '--wda-bundle', runner];
    const calibrate = ['wda-status', id, '--bundle', bundle, '--wda-bundle', runner, '--calibrate', '--require-prepared-runner'];
    const inventory = ({ tool, args }) => tool === 'xcrun' && args[3] === 'apps' || tool === 'pymobiledevice3' && args[0] === 'apps';
    const missing = kind => JSON.parse(blocked('INFRA', ...calibrate).stdout).details.reasonCode === kind;
    const taskDir = path.join(dir, 'code/.claude-data/orchestrator/lynx-view/tasks/test-kit');
    fs.mkdirSync(taskDir, { recursive: true });
    const makePlan = name => {
      const plan = path.join(taskDir, `${name}-plan.json`), image = path.join(taskDir, `${name}.png`);
      fs.writeFileSync(plan, JSON.stringify([
        [calibrate[0], ...calibrate.slice(2)],
        ['tap', '--bundle', bundle, '--target', 'point:373,833', '--no-auto-alerts'],
        ['screenshot', '--bundle', bundle, '--dvt', '--no-input', '--out', image],
      ]));
      return { plan, image };
    };
    const rawTap = '/wda/tapRaw', rawGet = `GET ${rawTap}`;
    const rawProof = reads => reads.find(row => row.endpoint === rawGet).rawTapProof;
    const noProof = { received: false, units: 'points', expected: { protocol: 1, width: 414, height: 896 }, fields: [] };
    const input = ({ tool, args }) => tool === 'wda' && (args[1] === '/actions'
      || args[0] === 'POST' && /tap|click|apps\/launch|alert\/accept/.test(args[1]));
    const alertPredicate = 'GET /wda/res/springboard-alert-v1';
    const inAppModal = 'DVT frame in-app modal and Profile target';
    run({ ...fixture, id, runner, registry, row, frame, snapshotRoutes, prepare, calibrate, inventory, missing, makePlan,
      rawTap, rawGet, rawProof, noProof, input, alertPredicate, inAppModal });
  }, { project: 'lynx-view', bundle: 'com.zhiliaoapp.musically.ep', label: 'TikTok M-Staff' });
}
