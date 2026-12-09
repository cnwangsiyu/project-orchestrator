import fs from 'node:fs';
import path from 'node:path';
import { foldCardLog } from '../board/card-log.mjs';
import { readJson, readText, jsonLines, sharedDir } from './task-storage.mjs';
import { withLock, writeJson } from './shared-file.mjs';

const day = 24 * 60 * 60_000;
export const resetCardHelp = 'send the card first: record a reset-redemption card with scope {account, cardId} in board/cards.ndjson; after an explicit yes, run `node scripts/user-queue.mjs answer <card-id> --choice "<用户原话>" --approved yes`, then retry with --user-ok <card-id>';
const refId = ref => typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(ref) && !/^standing:/i.test(ref);
const yes = /^(?:yes|approve(?:d)?|confirm(?:ed)?|同意|批准|确认|(?:同意|确认|批准|可以|允许)?(?:使用重置券|重置))[.!。！]?$/i;

const no = /^(?:no(?:[.!\s]|$)|declin(?:e|ed)\b|reject(?:ed)?\b|不(?:同意|批准|确认|重置)|暂缓|拒绝|取消)/i;

export function resetApprovalRef(ref, { account, cardId, now = Date.now(), shared = sharedDir() }) {
  if (!refId(ref)) return false;
  const events = jsonLines(readText(path.join(shared, 'board', 'cards.ndjson'))).filter(row => row?.id === ref);
  const card = foldCardLog(events, now).get(ref);
  const decision = card?.latest;
  if (decision?.row.event !== 'answered' || !decision.at || now - Date.parse(decision.at) > day) return false;
  const { answer, approved } = decision.row;
  const choice = typeof answer === 'string' ? answer.trim() : '';
  if (!choice || no.test(choice) || (approved === undefined ? !yes.test(choice) : approved !== true)) return false;
  const fields = [card.asked?.row, card.asked?.row.scope, decision.row, decision.row.scope].filter(Boolean);
  const actions = fields.map(row => row.action).filter(value => value !== undefined);
  if (actions.length ? actions.some(action => action !== 'reset-redemption')
    : !/(?:\breset\b|重置)/i.test(`${card.asked?.row.title ?? ''} ${answer}`)) return false;
  const accounts = fields.flatMap(row => [row.account === undefined ? undefined : [row.account], row.accounts]).filter(value => value !== undefined);
  return accounts.length > 0 && accounts.every(scope => Array.isArray(scope) && scope.length === 1 && scope[0] === account)
    && fields.every(row => row.cardId === undefined || cardId === undefined || row.cardId === cardId);
}

// Reserve one decision card/account/credit/idempotency key before the irreversible
// RPC. Keep the reservation alongside legacy route grants so neither path can
// use a fresh key after a lost response.
export function claimResetRedemption(file, { approvalRef, account, cardId, key, now = Date.now(), shared = sharedDir() }) {
  return withLock(file, () => {
    if (!resetApprovalRef(approvalRef, { account, cardId, now, shared })) throw Error(resetCardHelp);
    const rows = readJson(file, []);
    const matching = rows.filter(row => row?.userDecisionRef === approvalRef && (row.redemptionClaim
      || row.scopes?.some(scope => scope.action === 'reset-redemption')));
    const prior = matching.find(row => row.consumed);
    if (prior) {
      if (prior.revoked === true) throw Error(resetCardHelp);
      const claim = prior.redemptionClaim;
      if (claim?.account !== account || claim.cardId !== cardId || claim.key !== key) throw Error('reset-redemption approval already used');
      return;
    }
    const approval = matching.find(row => row.revoked === false && row.grantedAt <= now && now < row.expiresAt
      && row.scopes?.some(scope => scope.action === 'reset-redemption' && scope.cardId === cardId
        && scope.accounts?.length === 1 && scope.accounts[0] === account));
    if (!approval && matching.length) throw Error(resetCardHelp);
    const claim = approval ?? { id: `reset-claim:${approvalRef}`, userDecisionRef: approvalRef, kind: 'reset-redemption-claim', scopes: [] };
    claim.consumed = true;
    claim.redemptionClaim = { account, cardId, key };
    if (!approval) rows.push(claim);
    writeJson(file, rows, 1);
  });
}
