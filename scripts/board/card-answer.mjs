import { canonicalProject } from '../lib/project-aliases.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { iso, jsonLines, publicId, readText, sharedDir, withLock } from '../lib/task-storage.mjs';
import { foldCardLog } from './card-log.mjs';

const deviceScoped = row => row && (Object.hasOwn(row, 'devices') || Object.keys(row).some(key =>
  key.startsWith('deviceTest') || /^(?:test|restore)(?:Artifact|Apk)Sha256$/.test(key)));
const requireDecision = approved => {
  if (typeof approved !== 'boolean') throw Error('device-scoped card answer requires --approved yes|no');
};

// The device kit consumes board answers, not shared queue events.
export function answerBoardCard(id, { choice, note, approved }) {
  publicId(id, 'card or queue id');
  const file = path.join(sharedDir(), 'board', 'cards.ndjson');
  if (!fs.existsSync(file)) return false;
  return withLock(file, () => {
    const prior = readText(file), now = Date.now();
    const cards = foldCardLog(jsonLines(prior).filter(Boolean), now), card = cards.get(id);
    if (!card) {
      if ([...cards.values()].some(({ asked }) => asked?.row.queueId === id && deviceScoped(asked.row))) requireDecision(approved);
      return false;
    }
    if (!card.asked || card.latest.row.event !== 'asked') throw Error('board card must be open and cannot replace an existing answer');
    if (!choice?.trim()) throw Error('answer needs the user’s choice');
    const asked = card.asked.row;
    if (deviceScoped(asked)) requireDecision(approved);
    const row = { id, event: 'answered', at: iso(Math.max(now, Date.parse(card.asked.at) + 1)), project: canonicalProject(asked.project),
      answer: choice, ...(note && { note }), ...(approved !== undefined && { approved }) };
    fs.appendFileSync(file, (prior.endsWith('\n') ? '' : '\n') + JSON.stringify(row) + '\n', { mode: 0o600 });
    return true;
  });
}
