import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

execFileSync('python3', ['-B', fileURLToPath(new URL('../res/test/test_placement.py', import.meta.url))], { stdio: 'inherit' });
execFileSync(process.execPath, [fileURLToPath(new URL('./devbox-run-scenarios.mjs', import.meta.url))], {
  env: { ...process.env, DEVBOX_TEST_CASE: 'parent-slot' }, stdio: 'inherit',
});
