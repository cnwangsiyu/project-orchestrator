import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

execFileSync('python3', ['-B', fileURLToPath(new URL('../res/test/test_caps.py', import.meta.url))], { stdio: 'inherit' });
