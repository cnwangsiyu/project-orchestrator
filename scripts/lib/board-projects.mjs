import fs from 'node:fs';
import { projectAliases, readProjectAliases } from './project-aliases.mjs';

export const boardProjectsConfig = JSON.parse(fs.readFileSync(new URL('../board/projects.json', import.meta.url), 'utf8'));
const boardSlugs = Object.fromEntries(Object.entries(boardProjectsConfig).flatMap(([project, config]) =>
  (config.boardSlugs ?? []).map(slug => [slug, project])));
const retiredProjects = Object.keys(boardProjectsConfig).filter(slug => boardProjectsConfig[slug].retired);
const cache = new WeakMap();

// Use the existing runtime alias table, overlaying aliases scoped to boards.
// Do not add these split roots to global routing/resource directory resolution.
export function readBoardAliases(shared) {
  const runtime = readProjectAliases(shared);
  if (!cache.has(runtime)) {
    const aliases = projectAliases({ ...runtime.table, ...boardSlugs }, shared);
    const directories = projectAliases(Object.fromEntries(Object.keys(runtime.table)
      .filter(slug => !Object.hasOwn(boardSlugs, slug)).map(slug => [slug, aliases.resolve(slug)])), shared);
    cache.set(runtime, { ...aliases,
      isRetired: project => retiredProjects.some(slug => aliases.same(slug, project)),
      directory: (project, location) => directories.directory(aliases.resolve(project), location),
      legacySlugs: project => aliases.names(project).filter(slug => Object.hasOwn(boardSlugs, slug)),
    });
  }
  return cache.get(runtime);
}

export const canonicalBoardProject = project => readBoardAliases().resolve(project);
export const sameBoardProject = (first, second) => first === second || readBoardAliases().same(first, second);
export const retiredBoardProject = project => readBoardAliases().isRetired(project);

export function nightlyReviewTask(project, id, aliases = readBoardAliases()) {
  if (typeof id !== 'string' || !aliases.same(project, 'routing')) return null;
  return /^(?:routing-)?(nightly-review-\d{4}-\d{2}-\d{2})(?:-attempt-\d+)?$/.exec(id)?.[1] ?? null;
}

export const boardTaskId = (project, id, aliases) => nightlyReviewTask(project, id, aliases) ?? id;
