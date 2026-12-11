#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.argv.includes('--help')) {
  console.log('Run via run-all.mjs --on devbox --no-local-retry --files mini2-isolated-sim-scenarios.mjs');
  process.exit(0);
}
await import('../lib/suite-entry.mjs');
assert.equal(process.env.SUITE_LOCATION, 'mini2');
assert.equal(process.env.MINI2_MAX_BOOTED_SIMULATORS, '1');
const name = process.env.MINI2_SIM_NAME;
assert.match(name, /^kit-[\da-f-]{36}$/);
assert.equal(path.basename(process.env.MINI2_SIM_DEVICE_SET), 'simulators.noindex');
assert.equal(path.basename(path.dirname(process.env.MINI2_SIM_DEVICE_SET)), name.slice(4));

const sim = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', timeout: 240_000 }).trim();
const devices = () => Object.values(JSON.parse(sim('list', 'devices', '--json')).devices).flat();
assert.deepEqual(devices(), [], 'start in an empty run-owned set');
const runtime = JSON.parse(sim('list', 'runtimes', '--json')).runtimes.find(row =>
  row.isAvailable && row.identifier.includes('.iOS-') && row.supportedDeviceTypes?.some(type => type.name.startsWith('iPhone')));
assert.ok(runtime, 'an installed iOS simulator runtime is required');
const type = runtime.supportedDeviceTypes.find(type => type.name.startsWith('iPhone'));
const udid = sim('create', name, type.identifier, runtime.identifier);
assert.match(udid, /^[\dA-F-]{36}$/i);
assert.deepEqual(devices().map(({ name, udid, state }) => ({ name, udid, state })), [{ name, udid, state: 'Shutdown' }]);
sim('boot', udid);
sim('bootstatus', udid, '-d');
assert.deepEqual(devices().map(({ name, udid, state }) => ({ name, udid, state })), [{ name, udid, state: 'Booted' }]);
// Leave our blank device up long enough for at least two supervisor samples.
// The exact-set cleanup, shutdown and deletion are verified by the runner.
await sleep(12_000);
