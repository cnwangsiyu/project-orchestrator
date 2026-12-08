import '../lib/suite-direct-hint.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { directSuiteHint } from '../lib/suite-direct-hint.mjs';
import { suiteRegistry } from '../lib/suite-registry.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
for (const suite of suiteRegistry(root).filter(s => s.source.startsWith('scripts/test/') && s.source.endsWith('.mjs'))) {
  assert.match(fs.readFileSync(path.join(root, suite.source), 'utf8'), /^import '\.\.\/lib\/suite-direct-hint\.mjs';$/m, suite.source);
}
const base = { entry: 'scripts/test/land-scenarios.mjs', pid: 17, mainMini: () => true };
const hint = peers => directSuiteHint({ ...base, runningPids: () => peers });
assert.equal(hint([17, 22, 22, -1, NaN]), '');
assert.match(hint([17, 22, 23]), /^WARN:.*run-all\.mjs[^\n]*$/);
const shouldNotProbe = () => assert.fail('probe outside the direct main-mini fixture path');
for (const values of [{ managed: true }, { mainMini: () => false }, { entry: 'scripts/test/run-all.mjs' }, { entry: 'scripts/test/helpers/example.mjs' }]) {
  assert.equal(directSuiteHint({ ...base, ...values, runningPids: shouldNotProbe }), '');
}
console.log('PASS advisory suite warning threshold, skip paths and raw suite entry coverage');
