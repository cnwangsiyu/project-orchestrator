import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectStateRoot } from './project-aliases.mjs';
import { readBoardSnapshot } from './board-state.mjs';

export function landingPriority(shared, { project, taskId }) {
  return readBoardSnapshot(project, { shared, root: projectStateRoot(shared) }).board.tasks.some(row => row.id === taskId && row.landingPriority === true);
}

function board(shared, project, id, fields) {
  if (id.length > 200) id = `${id.slice(0, 180)}-${createHash('sha256').update(id).digest('hex').slice(0, 16)}`;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../board.mjs', import.meta.url)), 'set', id,
    '--project', project, ...Object.entries(fields).flatMap(([name, value]) => [`--${name}`, value])], {
    env: { ...process.env, RULES_SHARED: shared }, stdio: 'ignore', timeout: 5000,
  });
  const ok = result.status === 0;
  console.log(`NOTICE ${ok ? 'OK' : 'WARN'} ${project}/${id}`);
  return ok;
}

export function landingFailure(shared, items, { step = 'CHAIN', receipt, published, killed = false }) {
  return items.map(({ project, taskId }) => board(shared, project, `${taskId}-landing-failed`, {
    title: `Landing failed: ${taskId}`, state: 'blocked', blocker: 'external:landing owner needs to inspect the receipt',
    next: killed || published ? 'Verify main and any retained leases before recovery; do not relaunch blindly.' : 'Inspect the receipt and resolve the failure before retrying.',
    note: `${killed ? 'Landing owner exited without confirmation' : `Stopped at ${step}`}${published ? ` after publishing ${published}` : ''}; receipt: ${receipt}`,
  })).every(Boolean);
}

// A queued row wakes the kit owner. A row someone already works on keeps its state.
export function landingMainRed(shared, { file, base, baselineReport, passed }) {
  const id = `landing-main-red-${file.replace(/[^\w.-]/g, '-')}`;
  let open;
  try {
    open = readBoardSnapshot('orchestrator', { shared, root: projectStateRoot(shared) }).board.tasks
      .some(row => row.id === id && !['done', 'cancelled'].includes(row.state));
  } catch { /* An unreadable board must not hide the notice. */ }
  const short = sha => sha.slice(0, 8);
  const cause = !passed ? 'no recorded pass in the last 50 commits on main'
    : !passed.since.length ? 'it also has a recorded pass on this commit, so suspect a flake or the machine'
      : `last recorded green commit ${short(passed.revision)}; suspects, newest first: ${passed.since.map(short).join(' ')}`;
  console.log(`MAIN RED ${file} fails on ${short(base)}; ${cause}`);
  return board(shared, 'orchestrator', id, {
    title: `Main is red: ${file}`,
    ...(!open && { state: 'queued', next: 'Fix main first; every landing that runs this suite is blocked.' }),
    note: `Fails alone on clean main ${base}; ${cause}; receipt: ${baselineReport}`,
  });
}

export function landingFlake(shared, { file, base, baselineReport, isolationReport }) {
  return board(shared, 'orchestrator', `landing-flake-${file.replace(/[^\w.-]/g, '-')}`, {
    title: `Fix flaky landing suite: ${file}`, state: 'queued',
    next: 'Investigate the original failure and make the fixture deterministic.',
    note: `Base ${base}; isolated baseline receipt: ${baselineReport}; isolated candidate receipt: ${isolationReport}`,
  });
}
