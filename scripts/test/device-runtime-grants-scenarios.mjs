import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import { androidRuntimeGrants } from '../res/device-runtime-grants.mjs';

const bundle = 'org.example.permissions';
const names = ['ACCESS_BACKGROUND_LOCATION', 'ACCESS_FINE_LOCATION', 'RECORD_AUDIO', 'POST_NOTIFICATIONS'];
const permission = name => 'android.permission.' + name;
const states = new Map(names.map(name => [permission(name), false]));
const grants = [], modes = new Set();
const dump = () => `  Package [${bundle}] (1234):\n    requested permissions:\n${[...states.keys()].map(name => '      ' + name).join('\n')}\n    User 0: installed=true\n      runtime permissions:\n${[...states].map(([name, granted]) => `        ${name}: granted=${granted}, flags=[]`).join('\n')}\n        android.permission.CAMERA: granted=false, flags=[]\n`;
const command = async args => {
  if (args[0] === 'dumpsys') return dump();
  if (args[0] === 'pm') {
    const name = args.at(-1);
    assert.deepEqual(args.slice(0, -1), ['pm', 'grant', '--user', '0', bundle]);
    assert.ok(states.has(name), 'do not grant an undeclared permission');
    if (name === permission('ACCESS_BACKGROUND_LOCATION')) assert.equal(states.get(permission('ACCESS_FINE_LOCATION')), true);
    states.set(name, true); grants.push(name); return '';
  }
  const op = args[6];
  assert.deepEqual(args.slice(0, 2), ['cmd', 'appops']);
  assert.deepEqual(args.slice(3, 6), ['--user', '0', bundle]);
  if (args[2] === 'get') return op + ': ' + (modes.has(op) ? 'allow' : 'ignore');
  assert.deepEqual([args[2], args[7]], ['set', 'allow']);
  modes.add(op); return '';
};
const result = await androidRuntimeGrants(bundle, command);
assert.equal(result.readback, 'VERIFIED');
assert.deepEqual(new Set(result.granted), new Set(names.map(permission)));
assert.deepEqual(new Set(result.appops), new Set(['FINE_LOCATION', 'RECORD_AUDIO', 'POST_NOTIFICATION']));
assert.equal(grants.at(-1), permission('ACCESS_BACKGROUND_LOCATION'));
states.delete(permission('ACCESS_BACKGROUND_LOCATION')); modes.clear();
await androidRuntimeGrants(bundle, command);
assert.equal(modes.has('FINE_LOCATION'), false, 'a foreground-only declaration is not background-location scope');
assert.equal((await androidRuntimeGrants(bundle, async () => null)).readback, 'UNVERIFIED');
console.log('device runtime grant scenarios passed');
