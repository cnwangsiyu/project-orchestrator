import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, gitRun, ancestor } from './landing-git.mjs';
import { readRegularFile, replaceRegularFile, withLock } from './shared-file.mjs';

const ledgerFile = shared => path.join(shared, 'rules-owner-ledger.md');
const mappingKey = (project, task, source) => `${project}/${task} ${source}`;
const publishedRow = /^- \S+ published ([a-f0-9]{40}|[a-f0-9]{64}) \(([\w.:-]+)\/([\w.:-]+)\) from ([a-f0-9]{40}|[a-f0-9]{64})\.$/;
function readLedger(file) {
  try { return readRegularFile(file).toString('utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
function publishedMappings(text) {
  const mappings = new Map();
  for (const line of text.split('\n')) {
    const match = publishedRow.exec(line);
    if (!match) continue;
    const [, published, project, task, source] = match;
    const key = mappingKey(project, task, source);
    if (!mappings.has(key)) mappings.set(key, new Set());
    mappings.get(key).add(published);
  }
  return mappings;
}

export function recordLandingPublication(shared, items, published) {
  const file = ledgerFile(shared);
  withLock(file, () => {
    const prior = readLedger(file), mappings = publishedMappings(prior);
    const date = new Date().toISOString();
    const rows = items.filter(({ project, taskId, sha }) => !mappings.get(mappingKey(project, taskId, sha))?.has(published))
      .map(({ project, taskId, sha }) => `- ${date} published ${published} (${project}/${taskId}) from ${sha}.\n`);
    if (rows.length) replaceRegularFile(file, (prior && !prior.endsWith('\n') ? '\n' : '') + rows.join(''), { append: true });
  }, { ownerPid: true });
  return file;
}

const objectDir = repo => git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
const treeOf = (repo, sha) => git(repo, 'rev-parse', `${sha}^{tree}`);

export function landedTaskCheck({ live, main, shared }) {
  const mappings = publishedMappings(readLedger(ledgerFile(shared)));
  const mainObjects = objectDir(live), mainTree = treeOf(live, main);
  const reachable = new Map();
  let mainTrees;
  return ({ tree, sha, project, taskId }) => {
    for (const published of mappings.get(mappingKey(project, taskId, sha)) ?? []) {
      if (!reachable.has(published)) reachable.set(published,
        gitRun(live, ['cat-file', '-e', `${published}^{commit}`]).status === 0 && ancestor(live, published, main));
      if (reachable.get(published)) return `ledger ${published}`;
    }

    // Independent clones can read the pinned main without fetching into the task.
    const env = { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(mainObjects), GIT_NO_LAZY_FETCH: '1' };
    if (ancestor(tree, sha, main, env)) return 'ancestry';
    mainTrees ??= new Set(git(live, 'log', '--format=%T', main).split('\n'));
    if (mainTrees.has(treeOf(tree, sha))) return 'tree-equal';

    const cherry = gitRun(tree, ['cherry', main, sha], env);
    const patches = cherry.stdout?.trim().split('\n') ?? [];
    if (cherry.status === 0 && patches.every(line => line.startsWith('- '))) {
      // git cherry omits merges, whose conflict resolutions can carry changes.
      const commits = gitRun(tree, ['rev-list', '--count', `${main}..${sha}`], env);
      if (commits.status === 0 && Number(commits.stdout) === patches.length) return 'patch-equivalent';
    }

    // A real three-way merge can recognize squashes. Keep any synthesized
    // objects out of both input repositories, even when the merge conflicts.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-landing-objects-'));
    try {
      const merge = gitRun(tree, ['merge-tree', '--write-tree', '--no-messages', main, sha], {
        ...env, GIT_OBJECT_DIRECTORY: scratch,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: [objectDir(tree), mainObjects].map(dir => JSON.stringify(dir)).join(path.delimiter),
      });
      if (merge.status === 0 && merge.stdout.trim() === mainTree) return 'no-op merge';
      // Conflicts and probe failures are not evidence that a task was landed.
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
    return null;
  };
}
