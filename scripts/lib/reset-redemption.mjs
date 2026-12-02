import fs from 'node:fs';
import { withLock, writeJson } from './shared-file.mjs';

export const resetApprovalRef = ref => typeof ref === 'string' && ref.trim() !== '' && !/^standing:/i.test(ref.trim());

// Reserve one account/card/idempotency key before the irreversible RPC. A lost
// response can be retried with the exact same tuple, never with a fresh key.
export function claimResetRedemption(file, { approvalRef, account, cardId, key, now = Date.now() }) {
  return withLock(file, () => {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    const approval = rows.find(row => row?.id === approvalRef);
    if (!approval || !resetApprovalRef(approvalRef) || !resetApprovalRef(approval.userDecisionRef) || approval.revoked !== false
      || !(approval.grantedAt <= now && now < approval.expiresAt)
      || !approval.scopes?.some(scope => scope.action === 'reset-redemption' && scope.cardId === cardId
        && scope.accounts?.length === 1 && scope.accounts[0] === account)) {
      throw Error('ask the user (card): a current reset-redemption approval for this account and credit is required');
    }
    if (approval.consumed) {
      const claim = approval.redemptionClaim;
      if (claim?.account !== account || claim.cardId !== cardId || claim.key !== key) throw Error('reset-redemption approval already used');
      return;
    }
    approval.consumed = true;
    approval.redemptionClaim = { account, cardId, key };
    writeJson(file, rows, 1);
  });
}
