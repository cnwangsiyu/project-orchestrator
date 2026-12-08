import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

execFileSync('python3', ['-B', fileURLToPath(new URL('../res/test/test_placement.py', import.meta.url))], { stdio: 'inherit' });
