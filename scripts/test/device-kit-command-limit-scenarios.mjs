import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withWdaFixture } from './fixtures/device-kit-wda-start.mjs';

// A device command that hangs must end the suite with the reason, not leave it
// to the suite's own limit many minutes later. The runner lookup below hangs
// until the kit stops it after 8 s, always later than this fixture does.
const commandTimeoutMs = 7000;
withWdaFixture(({ lease, register, update, pass, blocked, registryPath }) => {
  const id = 'iphone11', runner = 'org.example.shared.wda';
  lease(id); register(id);
  const registry = JSON.parse(fs.readFileSync(registryPath));
  registry.devices[id][runner] = { project: 'shared', task: 'shared', name: 'Fixture WDA', version: '1.0/1', at: 1 };
  fs.writeFileSync(registryPath, JSON.stringify(registry));
  update({ wdaBundle: runner, wdaTap: true, iosLookupHang: runner });
  const reason = /^Error: res device wda-status iphone11 did not finish in 7 s; last native call: pymobiledevice3 apps query org\.example\.shared\.wda/;
  for (const run of [() => pass('wda-status', id), () => blocked('INFRA', 'wda-status', id)]) {
    const started = Date.now();
    assert.throws(run, reason);
    assert.ok(Date.now() - started < commandTimeoutMs + 5000, 'the hang ended with the command limit');
  }
}, { commandTimeoutMs });

console.log('device kit command limit scenarios passed');
