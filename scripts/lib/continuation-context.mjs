import { boardProjectsConfig as projects, canonicalBoardProject, readBoardAliases, retiredBoardProject } from './board-projects.mjs';
import path from 'node:path';
import { boardProjects, projectForOwner } from './task-board.mjs';
import { orchRoot, publicId } from './task-storage.mjs';

export function projectForTitle(title, boards, aliases = readBoardAliases()) {
  if (typeof title !== 'string' || !/主对话$/.test(title.trim())) return null;
  const name = title.trim().replace(/\s*主对话$/, '').toLowerCase();
  const matches = [...new Set([...Object.keys(projects), ...boards])].filter(project =>
    [project, projects[project]?.label, ...(projects[project]?.aliases ?? []), ...(projects[project]?.boardSlugs ?? [])]
      .some(alias => alias?.toLowerCase() === name));
  const canonical = [...new Set(matches.map(aliases.resolve))];
  return canonical.length === 1 ? canonical[0] : null;
}

export const cardProject = (project, aliases = readBoardAliases()) => aliases.resolve(projectForTitle(`${project} 主对话`, [], aliases) ?? project);

export function continuationProject(input, seen) {
  const owner = input.session_id;
  const explicit = input.project ?? input.project_name ?? (process.env.ORCHESTRATOR_PROJECT || seen[owner]?.project);
  if (explicit) {
    try { return retiredBoardProject(explicit) ? null : canonicalBoardProject(publicId(explicit, 'project')); } catch { /* use the owner association below */ }
  }
  const title = input.session_title ?? input.session_name ?? input.title ?? input.name ?? seen[owner]?.title;
  const boards = boardProjects();
  const namedProject = projectForTitle(title, boards);
  if (namedProject) return retiredBoardProject(namedProject) ? null : namedProject;
  if (typeof input.cwd === 'string') {
    const { samePath } = readBoardAliases();
    const project = boards.find(project => samePath(path.resolve(input.cwd), path.resolve(orchRoot(), project)));
    if (project) return project;
  }
  const previous = boards.length ? projectForOwner(owner) : null;
  return retiredBoardProject(previous) ? null : canonicalBoardProject(previous);
}
