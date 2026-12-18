import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readProjectAliases } from '../lib/project-aliases.mjs';

const res = fileURLToPath(new URL('./res', import.meta.url));
const run = promisify(execFile);

export function deviceLeaseStamp(id, observed, hold) {
  const relative = observed.until?.match(/^\+(\d+)([mh])$/);
  const deadline = relative ? (observed.start + Number(relative[1]) * (relative[2] === 'm' ? 60 : 3600)) * 1000
    : observed.until ? Date.parse(observed.until) : NaN;
  const fields = [id, observed.target, observed.pid, observed.start, observed.policy,
    observed.holder, observed.project, observed.task, String(hold.ino), String(hold.birthtimeNs)];
  return { generation: createHash('sha256').update(JSON.stringify(fields)).digest('hex'),
    deadline: Math.min((observed.start + 7200) * 1000, Number.isFinite(deadline) ? deadline : Infinity) };
}

// The reaper and controller use the same res lease check and generation format.
// Allow preempted holders to finish the device controller's own cleanup.
async function liveGeneration(root, { id, holder }, taskOwner, aliases) {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(id) || typeof holder !== 'string' || !holder) return;
  try {
    const dir = path.join(root, 'locks', id + '.d');
    const before = fs.lstatSync(dir, { bigint: true });
    if (!before.isDirectory()) return;
    const { stdout } = await run(res, ['device-lease', id, holder], {
      env: { ...process.env, RES_DIR: root }, timeout: 2500, maxBuffer: 32768,
    });
    const lease = JSON.parse(stdout);
    if (!aliases.same(lease.project, taskOwner.project) || lease.task !== taskOwner.task) return;
    const after = fs.lstatSync(dir, { bigint: true });
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino || before.birthtimeNs !== after.birthtimeNs) return;
    const stamp = deviceLeaseStamp(id, lease, after);
    if (stamp.deadline > Date.now()) return stamp.generation;
  } catch { /* No live, verified generation. */ }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const checks = new Map();
  const [root] = process.argv.slice(2);
  const { taskOwner, leases } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const aliases = readProjectAliases(root);
  const live = await Promise.all(leases.map(async (lease, index) => {
    const key = JSON.stringify([lease.id, lease.holder]);
    if (!checks.has(key)) checks.set(key, liveGeneration(root, lease, taskOwner, aliases));
    return await checks.get(key) === lease.generation ? index : null;
  }));
  console.log(JSON.stringify(live.filter(index => index !== null)));
}
