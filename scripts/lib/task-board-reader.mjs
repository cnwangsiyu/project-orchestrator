// Board observations must not initialize worker followers or account state.
// Share alias-aware snapshots with board writers without importing task-board.mjs.
export { BOARD_VERSION, boardFile, readBoard, readBoardSnapshot } from './board-state.mjs';
