import fs from 'node:fs';
import path from 'node:path';
import { boardProjects, projectForOwner } from './task-board.mjs';
import { orchRoot, publicId } from './task-storage.mjs';

const projects = JSON.parse(fs.readFileSync(new URL('../board/projects.json', import.meta.url), 'utf8'));

export function continuationProject(input, seen) {
  const owner = input.session_id;
  const explicit = input.project ?? input.project_name ?? (process.env.ORCHESTRATOR_PROJECT || seen[owner]?.project);
  if (explicit) {
    try { return publicId(explicit, 'project'); } catch { /* use the owner association below */ }
  }
  const title = input.session_title ?? input.session_name ?? input.title ?? input.name ?? seen[owner]?.title;
  const boards = boardProjects();
  if (typeof title === 'string' && /主对话$/.test(title.trim())) {
    const name = title.trim().replace(/\s*主对话$/, '').toLowerCase();
    const matches = [...new Set([...Object.keys(projects), ...boards])].filter(project =>
      project.toLowerCase() === name || projects[project]?.label.toLowerCase() === name);
    if (matches.length === 1) return matches[0];
  }
  if (typeof input.cwd === 'string') {
    const project = boards.find(project => path.resolve(input.cwd) === path.resolve(orchRoot(), project));
    if (project) return project;
  }
  return boards.length ? projectForOwner(owner) : null;
}
