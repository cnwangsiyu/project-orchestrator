// The long Darwin runs of the resource tests. Each has its own registry in a
// temporary directory, so they run side by side; the short ones stay in mini2-scenarios.mjs.
import '../lib/suite-direct-hint.mjs';
import '../lib/suite-entry.mjs';
import { resTest } from './fixtures/res-python.mjs';

const results = await Promise.allSettled(['test_local_control.py', 'test_dynamic_fix.py', 'test_placement.py'].map(resTest));
const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
for (const error of failures) console.error(error.message);
if (failures.length) process.exit(1);
console.log('PASS local admission, dynamic migration and placement contracts on Darwin');
