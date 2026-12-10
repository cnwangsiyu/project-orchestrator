import os from 'node:os';
import path from 'node:path';
import { isNightMode, userCardDeadline } from '../lib/night-mode.mjs';
import { iso, ndjson } from './read-data.mjs';

export const defaultBoardData = path.join(os.homedir(), '.claude/orchestrator/_shared/board');
const string = (value) => typeof value === 'string' ? value : '';

// File order breaks ties and orders legacy events without a timestamp.
// At the same timestamp, a close wins even if the ask was appended later.
function later(event, prior) {
  if (!prior) return true;
  if (!event.at || !prior.at) return event.index > prior.index;
  if (event.at !== prior.at) return event.at > prior.at;
  if (event.row.event === 'asked' && prior.row.event !== 'asked') return false;
  if (event.row.event !== 'asked' && prior.row.event === 'asked') return true;
  return event.index > prior.index;
}

export function foldCardLog(events, now) {
  const cards = new Map();
  const scopes = [];
  const supplements = [];
  for (const [index, row] of events.entries()) {
    if (row?.event === 'artifact-pin-supplement') {
      const id = row.card ?? row.id, at = iso(row.at);
      if (typeof id === 'string' && id && (row.card === undefined || row.card === id) && (row.id === undefined || row.id === id)
        && (row.at == null || at) && !(at && Date.parse(at) > now)) supplements.push({ id, row, at, index });
      continue;
    }
    if (row?.id && row.event === 'scope') {
      const at = iso(row.at);
      if (!(row.at != null && !at) && !(at && Date.parse(at) > now)) scopes.push({ row, at, index });
      continue;
    }
    const terminal = row?.event === 'answered' || row?.event === 'withdrawn';
    if (!row?.id || (!terminal && row.event !== 'asked')) continue;
    const at = iso(row.at);
    if (!at && (!terminal || row.at != null)) continue;
    if (at && Date.parse(at) > now) continue;
    const state = cards.get(row.id) ?? { asked: null, latest: null, closed: null, sends: [] };
    const event = { row, at, index };
    if (terminal) {
      if (later(event, state.closed)) state.closed = event;
    } else {
      state.sends.push(event);
      if (later(event, state.asked)) state.asked = event;
    }
    if (later(event, state.latest)) state.latest = event;
    cards.set(row.id, state);
  }
  for (const scope of scopes) {
    const state = cards.get(scope.row.id);
    const answer = state?.latest;
    if (answer?.row.event !== 'answered' || scope.index <= answer.index
      || (scope.at && answer.at && scope.at < answer.at)) continue;
    (state.scopes ??= []).push(scope.row);
  }
  for (const { id, row, at, index } of supplements) {
    const state = cards.get(id), answer = state?.latest;
    if (answer?.row.event !== 'answered' || answer.row.approved !== true || index <= answer.index
      || (at && answer.at && at < answer.at)) continue;
    (state.artifactPinSupplements ??= []).push(row);
  }
  return cards;
}

// Keep prior sends for the reminder cap, using the folded status for the current card.
export function cardSends(cards) {
  return [...cards.values()].flatMap(({ latest, closed, sends }) => sends.map(event => ({
    ...event.row, at: event.at,
    resolution: latest.row.event !== 'asked' ? latest.row.event
      : closed && later(closed, event) ? closed.row.event : null,
  })));
}

export function summarizeCards({ cards, malformed }, now) {
  const night = isNightMode(now);
  const detail = ({ asked, latest }) => ({ id: latest.row.id, title: string(asked?.row.title) || '待确认事项', project: string(asked?.row.project),
    at: asked?.at ?? latest.at, default: string(asked?.row.default), defaultAt: iso(asked?.row.defaultAt) ? new Date(userCardDeadline(Date.parse(asked.row.defaultAt))).toISOString() : null,
    ...(night && latest.row.event === 'asked' && { deadlinePaused: true }),
    answeredAt: latest.row.event === 'answered' ? latest.at ?? asked?.at ?? null : null,
    answer: latest.row.event === 'answered' ? string(latest.row.answer) : '' });
  const open = [...cards.values()].filter((row) => row.latest.row.event === 'asked').map(detail).sort((a, b) => a.at.localeCompare(b.at));
  const recent = [...cards.values()].filter((row) => row.latest.row.event === 'answered').map(detail)
    .sort((a, b) => (b.answeredAt ?? '').localeCompare(a.answeredAt ?? '')).slice(0, 3);
  const timeline = [...cards.values()].flatMap(({ asked, latest }) => {
    const rows = [];
    if (asked && now - Date.parse(asked.at) <= 12 * 3600_000) rows.push({ at: asked.at, project: string(asked.row.project), text: `提出待确认事项：${string(asked.row.title) || '未命名事项'}` });
    const answerAt = latest.at ?? asked?.at;
    if (latest.row.event === 'answered' && answerAt && now - Date.parse(answerAt) <= 12 * 3600_000) rows.push({ at: answerAt,
      project: string(asked?.row.project), text: `已回答：${string(asked?.row.title) || '待确认事项'}` });
    return rows;
  });
  return { open, recent, timeline, malformed };
}

export const overdueUserCards = (state, now) => isNightMode(now) ? []
  : summarizeCards(state, now).open.filter(card => Date.parse(card.defaultAt) <= now);

export async function readCardLog(data = defaultBoardData, now = Date.now(), signal) {
  const events = [];
  let malformed = 0;
  await ndjson(path.join(data, 'cards.ndjson'), signal, (row) => events.push(row), { optional: true, invalid: () => malformed++ });
  return { cards: foldCardLog(events, now), malformed };
}
