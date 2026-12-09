import { sameProject } from './project-aliases.mjs';
import fs from 'node:fs';
import { androidQuarantines } from '../res/dora-android-quarantine.mjs';
import { evidencePath } from '../res/dora-project-actions.mjs';
import { fail, secondsArg } from './device-observe-common.mjs';
import { record } from './device-observe-record.mjs';

export const doraObserveOptions = { record: ['bundle', 'out', 'seconds', 'approved-card'] };

export function doraObserveGeneration(root, context) {
  // Resolve the currently registered generation, never a serial supplied by the
  // caller. The owner socket still verifies the exact holder, project and task.
  const matches = [];
  try {
    for (const marker of androidQuarantines(root)) {
      const fd = fs.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (stat.isFile() && stat.size < 16_384) {
          const { generation, project, task } = JSON.parse(fs.readFileSync(fd, 'utf8'));
          if (sameProject(project, context.project, root) && task === context.task && /^[a-f0-9]{32}$/.test(generation)) matches.push(generation);
        }
      } finally { fs.closeSync(fd); }
    }
  } catch { /* No usable registration. */ }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) fail('LEASE_REQUIRED', 'multiple Dora Android leases match this task; specify --lease');
  fail('LEASE_REQUIRED', 'no registered Dora Android project lease matches this task');
}

export async function doraObserveRecord(opts, { dir, ops, assertRunning }) {
  try {
    if (!Object.entries(opts).every(([key, value]) => doraObserveOptions.record.includes(key) && typeof value === 'string'
      && value.length > 0 && value.length <= 4096 && !/[\r\n\t\0]/.test(value))) fail('USAGE', 'invalid Dora record options');
    const seconds = secondsArg(opts.seconds, 10);
    if (seconds > 300) fail('USAGE', 'Dora MP4 export supports at most 300 seconds');
    const out = evidencePath(dir, opts.out);
    await ops.checkpoint();
    if (opts.bundle) { await ops.verify(opts.bundle); await ops.foreground(opts.bundle, true); }
    const checkLease = () => {
      assertRunning();
      ops.assertBudget();
      return { deadline: ops.deadline() - ops.reserve() };
    };
    const receipt = await record({ ...opts, out }, { id: 'dora-android', target: ops.serial, checkLease });
    await ops.checkpoint();
    if (opts.bundle) await ops.foreground(opts.bundle, true);
    return receipt;
  } catch (error) {
    return { status: error.kind ?? 'FAILED', failure: error.kind ? error.message : 'Dora recording could not be completed',
      ...(error.details && { details: error.details }) };
  }
}
