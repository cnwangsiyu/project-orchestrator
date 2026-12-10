import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectStateRoot, readProjectAliases } from './project-aliases.mjs';
import { readBoard } from './task-board.mjs';

export function landingPriority(shared, { project, taskId }) {
  const aliases = readProjectAliases(shared);
  const directory = aliases.directory(project, slug => path.join(projectStateRoot(shared), slug));
  return readBoard(project, path.join(directory, 'board.json')).tasks.some(row => row.id === taskId && row.landingPriority === true);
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

export function landingFlake(shared, { file, base, baselineReport, isolationReport }) {
  return board(shared, 'orchestrator', `landing-flake-${file.replace(/[^\w.-]/g, '-')}`, {
    title: `Fix flaky landing suite: ${file}`, state: 'queued',
    next: 'Investigate the original failure and make the fixture deterministic.',
    note: `Base ${base}; isolated baseline receipt: ${baselineReport}; isolated candidate receipt: ${isolationReport}`,
  });
}
