// Board observations must not initialize worker followers or account state.
import path from 'node:path';
import { canonicalProject, sameProject } from './project-aliases.mjs';
import { projectDir, readJson } from './task-storage.mjs';

export const BOARD_VERSION = 1;
export const boardFile = project => path.join(projectDir(project), 'board.json');
const emptyBoard = project => ({ schemaVersion: BOARD_VERSION, project, tasks: [], updatedAt: null });
export const readBoard = (project, file = boardFile(project)) => {
  const board = readJson(file, emptyBoard(project));
  if (board.schemaVersion !== BOARD_VERSION || !sameProject(board.project, project) || !Array.isArray(board.tasks)) throw Error('unsupported or invalid board');
  return { ...board, project: canonicalProject(board.project) };
};
