import { readRegularFile } from './shared-file.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const projectShared = () => process.env.RULES_SHARED || path.join(process.env.ORCH_ROOT || path.join(os.homedir(), '.claude/orchestrator'), '_shared');
export const projectStateRoot = (shared = projectShared()) => process.env.ORCH_ROOT || (process.env.RULES_SHARED || shared !== projectShared()
  ? path.basename(shared) === '_shared' ? path.dirname(shared) : path.join(shared, 'projects')
  : path.join(os.homedir(), '.claude/orchestrator'));
export const projectDataRoot = () => process.env.ORCH_DATA_ROOT || path.join(os.homedir(), 'code/.claude-data/orchestrator');
export const aliasFile = (shared = projectShared()) => path.join(shared, 'project-aliases.json');
export const validProjectSlug = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);

export function projectAliases(table = {}, shared = projectShared()) {
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw Error('invalid project alias table');
  const entries = Object.entries(table);
  if (entries.some(([from, to]) => !validProjectSlug(from) || !validProjectSlug(to))) throw Error('invalid project alias slug');
  const canonical = new Map(entries);
  const resolve = value => {
    const seen = new Set();
    while (canonical.has(value)) {
      if (seen.has(value)) throw Error('cycle in project aliases');
      seen.add(value);
      value = canonical.get(value);
    }
    return value;
  };
  for (const [from] of entries) resolve(from);
  const names = value => {
    const target = resolve(value);
    return [target, ...entries.map(([from]) => from).filter(from => resolve(from) === target)];
  };
  const bareTask = (project, name) => {
    if (typeof name !== 'string') return name;
    const prefix = names(project).filter(Boolean).sort((a, b) => b.length - a.length).find(slug => name.startsWith(`${slug}-`));
    return prefix ? name.slice(prefix.length + 1) : name;
  };
  // Prefer the real canonical location after migration, but do not create it
  // while an older spelling still owns the directory (alias-only phase).
  const existing = (value, location) => {
    const candidates = names(value).map(location);
    return candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0];
  };
  const setting = (settings, project) => {
    const key = names(project).find(name => Object.hasOwn(settings, name));
    return key === undefined ? undefined : settings[key];
  };
  const pathRoots = [projectStateRoot(shared), projectDataRoot()];
  const canonicalPath = value => {
    if (typeof value !== 'string' || !path.isAbsolute(value) || value !== path.normalize(value)) return value;
    for (const root of pathRoots) {
      if (!value.startsWith(`${root}${path.sep}`)) continue;
      const [project, ...suffix] = value.slice(root.length + 1).split(path.sep);
      const resolved = resolve(project);
      return resolved === project ? value : [root, resolved, ...suffix].join(path.sep);
    }
    return value;
  };
  return { table, resolve, names, bareTask, existing, setting, samePath: (first, second) => canonicalPath(first) === canonicalPath(second), same: (first, second) => resolve(first) === resolve(second) };
}

export function readProjectAliases(shared = projectShared()) {
  let text;
  try { text = readRegularFile(aliasFile(shared)).toString('utf8'); }
  catch (error) { if (error.code === 'ENOENT') return projectAliases({}, shared); throw error; }
  let table;
  try { table = JSON.parse(text); } catch { throw Error(`invalid project alias JSON: ${aliasFile(shared)}`); }
  return projectAliases(table, shared);
}

export const canonicalProject = (project, shared) => readProjectAliases(shared).resolve(project);
export const sameProject = (first, second, shared) => readProjectAliases(shared).same(first, second);
export const projectMutationGate = (shared = projectShared()) => path.join(shared, '.project-rename');
