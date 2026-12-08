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
  const links = new Map(entries), canonical = new Map(), groups = new Map();
  for (const [from] of entries) {
    const seen = new Set();
    let target = from;
    while (links.has(target)) {
      if (seen.has(target)) throw Error('cycle in project aliases');
      seen.add(target);
      target = links.get(target);
    }
    canonical.set(from, target);
    if (!groups.has(target)) groups.set(target, [target]);
    groups.get(target).push(from);
  }
  for (const group of groups.values()) Object.freeze(group);
  const prefixes = new Map([...groups].map(([target, group]) =>
    [target, [...group].sort((a, b) => b.length - a.length).map(slug => `${slug}-`)]));
  const resolve = value => canonical.get(value) ?? value;
  const hasAlias = value => groups.has(resolve(value));
  const names = value => {
    const target = resolve(value);
    return groups.get(target) ?? [target];
  };
  const bareTask = (project, name) => {
    if (typeof name !== 'string') return name;
    const group = prefixes.get(resolve(project));
    if (!group) return project && name.startsWith(`${project}-`) ? name.slice(project.length + 1) : name;
    const prefix = group.find(prefix => name.startsWith(prefix));
    return prefix ? name.slice(prefix.length) : name;
  };
  const existing = (value, location) => {
    const candidates = names(value).map(location);
    return candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0];
  };
  // A project directory belongs to its real location, not to a symlink or a
  // component below it. Reject split roots even if one has no board yet.
  const directory = (value, location) => {
    const candidates = names(value).map(location);
    if (candidates.length === 1) return candidates[0];
    const real = candidates.filter(candidate => fs.lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory());
    if (real.length > 1) throw Error(`project directory conflict: ${real.join(' and ')}`);
    return real[0] ?? candidates[0];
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
  return { table: Object.freeze(Object.fromEntries(entries)), resolve, names, hasAlias, bareTask, existing, directory, setting,
    samePath: (first, second) => canonicalPath(first) === canonicalPath(second), same: (first, second) => first === second || resolve(first) === resolve(second) };
}

const cache = new Map();
let warned = false;
export function readProjectAliases(shared = projectShared(), { strict = false } = {}) {
  const file = aliasFile(shared);
  let stat, error;
  try { stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true }); }
  catch (failure) { error = failure; }
  const version = stat ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}:${stat.ctimeNs}` : error ? `error:${error.code}` : 'missing';
  const key = `${file}\0${projectStateRoot(shared)}\0${projectDataRoot()}`;
  let cached = cache.get(key);
  if (cached?.version !== version) {
    let aliases;
    if (stat) try {
      if (!stat.isFile() || stat.nlink !== 1n) throw Error('expected a single-link regular file');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(readRegularFile(file));
      let table;
      try { table = JSON.parse(text); } catch { throw Error('invalid project alias JSON'); }
      aliases = projectAliases(table, shared);
    } catch (failure) { error = failure; }
    cached = { version, aliases: aliases ?? projectAliases({}, shared), error };
    cache.set(key, cached);
  }
  if (cached.error) {
    const message = `${file}: ${cached.error.message}`;
    if (!warned) {
      warned = true;
      console.error(`WARNING: project aliases disabled; ${message}`);
    }
    // Only the migration tool is strict: it must not replace a corrupt table.
    if (strict) throw Error(message);
  }
  return cached.aliases;
}

export const canonicalProject = (project, shared) => readProjectAliases(shared).resolve(project);
export const sameProject = (first, second, shared) => first === second || readProjectAliases(shared).same(first, second);
export const projectMutationGate = (shared = projectShared()) => path.join(shared, '.project-rename');
export const projectRenameMarker = (shared = projectShared()) => path.join(shared, '.project-rename-in-progress.json');
export function projectRenameInProgress(project, shared = projectShared()) {
  let marker;
  try { marker = JSON.parse(readRegularFile(projectRenameMarker(shared))); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const { from, to, pid } = marker;
  const { same } = readProjectAliases(shared);
  if (!same(project, from) && !same(project, to)) return false;
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}
