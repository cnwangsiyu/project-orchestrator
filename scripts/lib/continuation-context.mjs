import { canonicalProject, readProjectAliases } from './project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { boardProjects, projectForOwner } from './task-board.mjs';
import { orchRoot, publicId } from './task-storage.mjs';

const projects = JSON.parse(fs.readFileSync(new URL('../board/projects.json', import.meta.url), 'utf8'));

export function projectForTitle(title, boards, aliases = readProjectAliases()) {
  if (typeof title !== 'string' || !/主对话$/.test(title.trim())) return null;
  const name = title.trim().replace(/\s*主对话$/, '').toLowerCase();
  const matches = [...new Set([...Object.keys(projects), ...boards])].filter(project =>
    [project, projects[project]?.label, ...(projects[project]?.aliases ?? [])]
      .some(alias => alias?.toLowerCase() === name));
  const canonical = [...new Set(matches.map(aliases.resolve))];
  return canonical.length === 1 ? canonical[0] : null;
}

export const cardProject = (project, aliases = readProjectAliases()) => aliases.resolve(projectForTitle(`${project} 主对话`, [], aliases) ?? project);

export function continuationProject(input, seen) {
  const owner = input.session_id;
  const explicit = input.project ?? input.project_name ?? (process.env.ORCHESTRATOR_PROJECT || seen[owner]?.project);
  if (explicit) {
    try { return canonicalProject(publicId(explicit, 'project')); } catch { /* use the owner association below */ }
  }
  const title = input.session_title ?? input.session_name ?? input.title ?? input.name ?? seen[owner]?.title;
  const boards = boardProjects();
  const namedProject = projectForTitle(title, boards);
  if (namedProject) return namedProject;
  if (typeof input.cwd === 'string') {
    const { samePath } = readProjectAliases();
    const project = boards.find(project => samePath(path.resolve(input.cwd), path.resolve(orchRoot(), project)));
    if (project) return project;
  }
  return boards.length ? projectForOwner(owner) : null;
}
